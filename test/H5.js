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

const P = (usd) => BigInt(usd) * 10n ** 8n;

async function setupExecuted() {
  const ctx = await deployDaoFixture();
  const { fundingMgr, mockFeed } = ctx;
  const id = await openFundingRequest(ctx, { softCapAmount: 10e6, hardCapAmount: 10e6 });
  const voters = await makeVoters(ctx, 10);
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  return { ctx, id, mockFeed };
}

/// Make the TWAP equal `usd` in a block mined exactly at `ts`.
async function priceAt(feed, usd, ts) {
  await feed.pushRound(P(usd), ts - 3600);
  await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
}

describe("H-5: time-decaying price deviation guard", function () {
  const amt = ethers.utils.parseUnits("0.1", 18);

  it("sets lastPriceAt in the constructor", async function () {
    const { dao } = await deployDaoFixture();
    expect((await dao.lastPriceAt()).gt(0)).to.equal(true);
    expect((await dao.lastPriceAt()).toNumber()).to.be.closeTo((await now()), 600);
  });

  it("a +20% move within minutes reverts, but converts after one day", async function () {
    const { ctx, id, mockFeed } = await setupExecuted();
    const { dao } = ctx;

    // Anchor lastPrice at $1000 through an accepted conversion.
    const T0 = (await now()) + 10000;
    await priceAt(mockFeed, 1000, T0);
    await dao.exchangeInvUsdForInv(id, amt);
    expect((await dao.lastPrice()).toBigInt()).to.equal(P(1000) * 10n ** 10n);
    expect((await dao.lastPriceAt()).toNumber()).to.equal(T0);

    // Minutes later +20% is outside the ~10% band.
    const T1 = T0 + 3600;
    await priceAt(mockFeed, 1200, T1);
    await expectError(dao.exchangeInvUsdForInv(id, amt), "PriceOutOfBounds");

    // One day after lastPriceAt the band is 20%, so +20% converts.
    const T2 = T0 + 86400 + 3600;
    await priceAt(mockFeed, 1200, T2);
    await dao.exchangeInvUsdForInv(id, amt);
    expect((await dao.lastPrice()).toBigInt()).to.equal(P(1200) * 10n ** 10n);
    expect((await dao.lastPriceAt()).toNumber()).to.equal(T2);
  });

  it("a move beyond the widened band still reverts", async function () {
    const { ctx, id, mockFeed } = await setupExecuted();
    const { dao } = ctx;
    const T0 = (await now()) + 10000;
    await priceAt(mockFeed, 1000, T0);
    await dao.exchangeInvUsdForInv(id, amt);
    const T1 = T0 + 86400 + 3600; // about 1.04 days: band about 20.4%
    await priceAt(mockFeed, 1300, T1);
    await expectError(dao.exchangeInvUsdForInv(id, amt), "PriceOutOfBounds");
  });

  it("activating a feed refreshes lastPriceAt", async function () {
    const { dao, mockFeed } = await deployDaoFixture();
    await dao.proposePriceFeed(mockFeed.address);
    const T = (await now()) + 72 * 3600 + 10;
    await mockFeed.pushRound(P(1000), T - 600);
    await ethers.provider.send("evm_setNextBlockTimestamp", [T]);
    await dao.activatePriceFeed();
    expect((await dao.lastPriceAt()).toNumber()).to.equal(T);
  });
});
