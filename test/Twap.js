const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  openFundingRequest,
  makeVoters,
  castVote,
  toAfterVoting,
  now,
  expectError,
} = require("./fixtures");

const E8 = 10n ** 8n; // feed decimals
const E10 = 10n ** 10n; // 8 -> 18 decimals
const P = (usd) => BigInt(usd) * E8;

/// Weighted average in feed units: segments = [[seconds, usd], ...] -> scaled to 18 decimals.
function twapOf(segments) {
  let sum = 0n;
  let total = 0n;
  for (const [dt, usd] of segments) {
    sum += BigInt(dt) * P(usd);
    total += BigInt(dt);
  }
  return (sum / total) * E10;
}

/// Read the DAO's TWAP in a block mined exactly at `ts` (proposePriceFeed reports it in its event).
async function twapAt(ctx, ts) {
  await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
  const tx = await ctx.dao.proposePriceFeed(ctx.mockFeed.address);
  const rc = await tx.wait();
  const ev = rc.events.find((e) => e.event === "PriceFeedProposed");
  return { twap: ev.args.newPrice.toBigInt(), gasUsed: rc.gasUsed.toNumber() };
}

/// The fixture's feed has one $1,000 round from deployment, well before Q.
async function setup() {
  const ctx = await deployDaoFixture();
  const Q = (await now()) + 100000;
  return { ctx, feed: ctx.mockFeed, Q };
}

describe("TWAP from the Chainlink feed (RV09 §4)", function () {
  it("single round: a round older than the window is the price", async function () {
    const { ctx, feed, Q } = await setup();
    expect((await ctx.dao.lastPrice()).toBigInt()).to.equal(P(1000) * E10); // set at deployment
    await feed.pushRound(P(1500), Q - 7200);
    expect((await twapAt(ctx, Q)).twap).to.equal(P(1500) * E10);
  });

  it("several rounds inside the window are weighted by how long each was live", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1200), Q - 3000);
    await feed.pushRound(P(1100), Q - 1200);
    // [Q-3600, Q-3000] $1000 (old round, clipped), [Q-3000, Q-1200] $1200, [Q-1200, Q] $1100
    expect((await twapAt(ctx, Q)).twap).to.equal(twapOf([[600, 1000], [1800, 1200], [1200, 1100]]));
  });

  it("a round older than the window counts only for its time inside the window", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(2000), Q - 1800);
    expect((await twapAt(ctx, Q)).twap).to.equal(P(1500) * E10); // half $1000, half $2000
  });

  it("stops at a phase boundary and averages over the time covered", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.setPhase(2);
    await feed.pushRound(P(2000), Q - 1800); // aggregator round 1 of phase 2
    // Without the boundary stop this would be $1500
    expect((await twapAt(ctx, Q)).twap).to.equal(P(2000) * E10);
  });

  it("a stale feed reverts", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1000), Q - 24 * 3600 - 1);
    await ethers.provider.send("evm_setNextBlockTimestamp", [Q]);
    await expectError(ctx.dao.proposePriceFeed(feed.address), "OracleStale");
  });

  it("a spike in one round moves the TWAP less than the spot price", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1000), Q - 3000);
    await feed.pushRound(P(3000), Q - 60);
    const spot = (await feed.latestRoundData()).answer.toBigInt() * E10;
    const { twap } = await twapAt(ctx, Q);
    expect(twap).to.equal(twapOf([[3540, 1000], [60, 3000]])); // ~$1,033
    expect(spot).to.equal(P(3000) * E10);
    expect(twap * 100n < P(1050) * E10 * 100n).to.equal(true);
  });

  it("a round updated in the current block gets no weight yet", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1000), Q - 1800);
    await feed.pushRound(P(2000), Q);
    expect((await twapAt(ctx, Q)).twap).to.equal(P(1000) * E10);

    // ...unless it is the only round available, then it is the price
    await feed.setPhase(3);
    const Q2 = Q + 73 * 3600; // past the 72-hour proposal cooldown
    await feed.pushRound(P(2000), Q2);
    expect((await twapAt(ctx, Q2)).twap).to.equal(P(2000) * E10);
  });

  it("stops when getRoundData reverts", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1200), Q - 3000);
    const missing = await feed.latestRound();
    await feed.pushRound(P(1100), Q - 1200);
    await feed.clearRound(missing);
    expect((await twapAt(ctx, Q)).twap).to.equal(P(1100) * E10);
  });

  it("handles a feed that reports roundId 0 without underflowing", async function () {
    const { ctx, feed, Q } = await setup();
    await feed.pushRound(P(1500), Q - 1800);
    await feed.setZeroRoundIds(true);
    expect((await twapAt(ctx, Q)).twap).to.equal(P(1500) * E10);
  });

  it("reads at most MAX_ROUNDS (24) rounds", async function () {
    const { ctx, feed, Q } = await setup();
    // 30 rounds inside the window, 100s apart. The oldest 6 are $5000, the newest 24 are $1000.
    for (let i = 0; i < 30; i++) {
      await feed.pushRound(P(i < 6 ? 5000 : 1000), Q - 3000 + i * 100);
    }
    const { twap, gasUsed } = await twapAt(ctx, Q);
    expect(twap).to.equal(P(1000) * E10);

    const single = await setup();
    await single.feed.pushRound(P(1000), single.Q - 7200);
    const one = await twapAt(single.ctx, single.Q);
    console.log(`      gas: proposePriceFeed with 1 round ${one.gasUsed}, with 24 rounds ${gasUsed}`);
  });

  it("INV-USD exchange converts at the TWAP and keeps the 10% deviation guard", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, invUsd, deployer, mockFeed } = ctx;
    // Pass a request: soft cap = hard cap = $10, ten voters at $1 each -> mints 10 INV-USD
    const id = await openFundingRequest(ctx, { softCapAmount: 10e6, hardCapAmount: 10e6 });
    const voters = await makeVoters(ctx, 10);
    for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.releaseFundingRequest(id);
    await fundingMgr.mintTokensForFundingRequest(id);
    expect((await invUsd.balanceOf(deployer.address)).toString()).to.equal(ethers.utils.parseUnits("10", 18).toString());

    // A short spike barely moves the TWAP, so the exchange goes through at the TWAP, not the spot
    const Q1 = (await now()) + 10000;
    await mockFeed.pushRound(P(1000), Q1 - 3000);
    await mockFeed.pushRound(P(3000), Q1 - 60);
    const amount = ethers.utils.parseUnits("0.5", 18);
    await ethers.provider.send("evm_setNextBlockTimestamp", [Q1]);
    const rc = await (await dao.exchangeInvUsdForInv(id, amount)).wait();
    const ev = rc.events.find((e) => e.event === "Exchanged");
    const twap = twapOf([[3540, 1000], [60, 3000]]);
    expect(ev.args.invAmount.toBigInt()).to.equal((amount.toBigInt() * 10n ** 18n) / twap);
    expect((await dao.lastPrice()).toBigInt()).to.equal(twap);

    // A sustained 45% move trips the guard
    const Q2 = Q1 + 10000;
    await mockFeed.pushRound(P(1500), Q2 - 3600);
    await ethers.provider.send("evm_setNextBlockTimestamp", [Q2]);
    await expectError(dao.exchangeInvUsdForInv(id, amount), "PriceOutOfBounds");
  });
});
