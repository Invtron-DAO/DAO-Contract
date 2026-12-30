const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, expectError, now } = require("./fixtures");

const P = (usd) => BigInt(usd) * 10n ** 8n;
const H = 3600;

async function newFeed(usd) {
  return (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, P(usd));
}

/// Jump the clock by `secs` and refresh the given feeds so they stay valid.
async function advance(secs, feeds) {
  await ethers.provider.send("evm_increaseTime", [secs]);
  await ethers.provider.send("evm_mine", []);
  const t = await now();
  for (const [f, usd] of feeds) await f.pushRound(P(usd), t - 3700);
}

describe("O-6: feed proposals have a 72-hour cooldown", function () {
  it("re-proposing within 72 hours reverts and works after", async function () {
    const { dao, gov, mockFeed } = await deployDaoFixture();
    const f1 = await newFeed(1000);
    const f2 = await newFeed(1000);
    await dao.proposePriceFeed(f1.address);
    const t0 = await now();
    expect((await dao.nextFeedProposalAt()).toNumber()).to.be.within(t0 + 72 * H - 5, t0 + 72 * H + 5);
    await advance(71 * H, [[mockFeed, 1000], [f2, 1000]]);
    await expectError(dao.proposePriceFeed(f2.address), "FeedProposalCooldown");
    expect(await dao.pendingFeed()).to.equal(f1.address);
    await advance(2 * H, [[mockFeed, 1000], [f2, 1000]]);
    await dao.proposePriceFeed(f2.address);
    expect(await dao.pendingFeed()).to.equal(f2.address);
  });

  it("after an Endorser cancel the E-CEO waits 72 hours", async function () {
    const { dao, gov, mockFeed, signers, extraEndorsers } = await deployDaoFixture();
    const f1 = await newFeed(1000);
    const f2 = await newFeed(1000);
    await dao.proposePriceFeed(f1.address);
    await advance(60 * H, [[mockFeed, 1000], [f2, 1000]]);
    const all = signers.concat(extraEndorsers);
    for (let i = 0; i < 14; i++) await gov.connect(all[i]).cancelPriceFeed();
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
    const tc = await now();
    expect((await dao.nextFeedProposalAt()).toNumber()).to.be.within(tc + 72 * H - 5, tc + 72 * H + 5);
    // 72h since the proposal have passed, but not since the cancellation
    await advance(20 * H, [[mockFeed, 1000], [f2, 1000]]);
    await expectError(dao.proposePriceFeed(f2.address), "FeedProposalCooldown");
    await advance(53 * H, [[mockFeed, 1000], [f2, 1000]]);
    await dao.proposePriceFeed(f2.address);
    expect(await dao.pendingFeed()).to.equal(f2.address);
  });
});
