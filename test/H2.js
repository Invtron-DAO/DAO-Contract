const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, expectError, now, eventsOf } = require("./fixtures");

const P = (usd) => BigInt(usd) * 10n ** 8n;
const H = 3600;
const DAY = 86400;

async function newFeed(usd, decimals = 8) {
  const F = await ethers.getContractFactory("MockV3Aggregator");
  return F.deploy(decimals, BigInt(usd) * 10n ** BigInt(decimals));
}

/// Jump the clock by `secs` and make every given feed fresh at the new time.
async function advance(secs, feeds) {
  await ethers.provider.send("evm_increaseTime", [secs]);
  await ethers.provider.send("evm_mine", []);
  const t = await now();
  for (const [f, usd] of feeds) await f.pushRound(P(usd), t - 3700);
}

describe("H-2: timelocked price-feed swap", function () {
  it("only the E-CEO can propose; zero address and bad feeds revert", async function () {
    const { dao, gov, signers } = await deployDaoFixture();
    const f = await newFeed(1000);
    await expectError(dao.connect(signers[5]).proposePriceFeed(f.address), "OnlyCeo");
    await expectError(dao.proposePriceFeed(ethers.constants.AddressZero), "InvalidFeedAddress");
    const big = await newFeed(1, 19);
    await expectError(dao.proposePriceFeed(big.address), "OracleDecimalsTooLarge");
  });

  it("there is no instant swap: activation before the delay reverts", async function () {
    const { dao, gov, mockFeed } = await deployDaoFixture();
    const f = await newFeed(1050);
    await dao.proposePriceFeed(f.address);
    await expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
    await advance(72 * H - 100, [[mockFeed, 1000], [f, 1050]]);
    await expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
    expect(await dao.pendingFeed()).to.equal(f.address);
  });

  it("normal path: within 10% activates after 72h and sets lastPrice and lastPriceAt", async function () {
    const { dao, gov, mockFeed } = await deployDaoFixture();
    const f = await newFeed(1050);
    const prc = await (await dao.proposePriceFeed(f.address)).wait();
    expect(prc.events.some((e) => e.event === "PriceFeedProposed")).to.equal(true);
    expect(await dao.pendingFeedEmergency()).to.equal(false);
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1050]]);
    const rc = await (await dao.activatePriceFeed()).wait();
    const ev = rc.events.find((e) => e.event === "PriceFeedActivated");
    expect(ev.args.oldFeed).to.equal(mockFeed.address);
    expect(ev.args.newFeed).to.equal(f.address);
    expect(ev.args.newPrice.toBigInt()).to.equal(P(1050) * 10n ** 10n);
    expect((await dao.lastPrice()).toBigInt()).to.equal(P(1050) * 10n ** 10n);
    expect((await dao.lastPriceAt()).toNumber()).to.equal((await now()));
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
    await expectError(dao.activatePriceFeed(), "NoPendingFeed");
  });

  it("more than 10% apart is an emergency: 7 days", async function () {
    const { dao, gov, mockFeed } = await deployDaoFixture();
    const f = await newFeed(1200);
    await dao.proposePriceFeed(f.address);
    expect(await dao.pendingFeedEmergency()).to.equal(true);
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1200]]);
    await expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
    await advance(4 * DAY + 10, [[mockFeed, 1000], [f, 1200]]);
    await dao.activatePriceFeed();
    expect((await dao.lastPrice()).toBigInt()).to.equal(P(1200) * 10n ** 10n);
  });

  it("emergency when the old feed is stale: the dead feed does not block the swap", async function () {
    const { dao, gov } = await deployDaoFixture();
    await advance(2 * DAY, []); // the old feed is now older than maxPriceAge
    const f = await newFeed(1000);
    await f.pushRound(P(1000), (await now()) - 10);
    await dao.proposePriceFeed(f.address);
    expect(await dao.pendingFeedEmergency()).to.equal(true);
    await advance(7 * DAY - 100, [[f, 1000]]);
    await expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
    await advance(200, [[f, 1000]]);
    await dao.activatePriceFeed();
    expect((await dao.pendingFeed())).to.equal(ethers.constants.AddressZero);
  });

  it("a normal proposal that fails the 10% re-check at activation is dropped", async function () {
    const { dao, gov, mockFeed } = await deployDaoFixture();
    const f = await newFeed(1050);
    await dao.proposePriceFeed(f.address);
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1300]]); // new feed moved away
    const before = await dao.lastPrice();
    const rc = await (await dao.activatePriceFeed()).wait();
    expect(rc.events.some((e) => e.event === "PriceFeedProposalDropped")).to.equal(true);
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
    expect((await dao.lastPrice()).toString()).to.equal(before.toString());
  });

  it("an Endorser majority cancels; each Endorser votes once; non-Endorsers cannot", async function () {
    const { dao, gov, signers, extraEndorsers, mockFeed } = await deployDaoFixture();
    const f = await newFeed(1000);
    await expectError(gov.connect(signers[1]).cancelPriceFeed(), "NoPendingFeed");
    await dao.proposePriceFeed(f.address);
    const all = signers.concat(extraEndorsers); // 26 active Endorsers, majority is 14
    const outsider = ethers.Wallet.createRandom().connect(ethers.provider);
    await signers[0].sendTransaction({ to: outsider.address, value: ethers.utils.parseEther("1") });
    await expectError(gov.connect(outsider).cancelPriceFeed(), "OnlyEndorser");
    for (let i = 0; i < 13; i++) await gov.connect(all[i]).cancelPriceFeed();
    await expectError(gov.connect(all[0]).cancelPriceFeed(), "EndorserAlreadyVoted");
    expect(await dao.pendingFeed()).to.equal(f.address);
    const crc = await (await gov.connect(all[13]).cancelPriceFeed()).wait();
    expect(eventsOf(dao, crc, "PriceFeedProposalCancelled").length).to.equal(1);
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
    await advance(8 * DAY, [[mockFeed, 1000], [f, 1000]]);
    await expectError(dao.activatePriceFeed(), "NoPendingFeed");
  });

  it("a new proposal replaces the old one, restarts the delay and resets cancel votes", async function () {
    const { dao, gov, signers, mockFeed } = await deployDaoFixture();
    const f1 = await newFeed(1000);
    const f2 = await newFeed(1010);
    await dao.proposePriceFeed(f1.address);
    await gov.connect(signers[1]).cancelPriceFeed();
    await advance(73 * H, [[mockFeed, 1000], [f2, 1010]]); // past the 72-hour proposal cooldown
    await dao.proposePriceFeed(f2.address);
    expect(await dao.pendingFeed()).to.equal(f2.address);
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(0);
    await gov.connect(signers[1]).cancelPriceFeed(); // allowed again on the new proposal
    await advance(20 * H, [[mockFeed, 1000], [f2, 1010]]);
    await expectError(dao.activatePriceFeed(), "FeedDelayNotElapsed");
  });
});
