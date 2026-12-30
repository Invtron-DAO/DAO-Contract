const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  fundingDetails,
  makeVoters,
  castVote,
  toAfterVoting,
  expectError,
  increaseTime,
  now,
  DEFAULT_SETTINGS,
  endorseFunding,
} = require("./fixtures");

const E18 = ethers.BigNumber.from(10).pow(18);
// Cap 1 bps = 100,000 INV. A price of $0.001 per INV.
const SETTINGS = { yearlyMintCapBps: 1, minValidPrice: 1, feedPrice: 100000 };
const CAP = E18.mul(100_000);

const refreshFeed = async (feed) => feed.pushRound(100000, (await now()) - 3600);

async function setup() {
  const ctx = await deployDaoFixture({ endorserHoldingInv: "11000000", settings: SETTINGS });
  const { fundingMgr } = ctx;
  // The $100 fee is 100,000 INV at this price, more than the helper's default approval.
  await ctx.dao.approve(ctx.dao.address, E18.mul(200_000));
  await ctx.dao.setDailyLimitPercent(100); // a request takes the limit in force when it is submitted
  await fundingMgr.createFundingRequest(fundingDetails({ softCapAmount: 100e6, hardCapAmount: 300e6, dailyLimitPercent: 100 }));
  const id = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
  await endorseFunding(ctx, id);
  const voters = await makeVoters(ctx, 20, "25000000");
  for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
  await toAfterVoting(fundingMgr, id);
  await fundingMgr.releaseFundingRequest(id);
  await fundingMgr.mintTokensForFundingRequest(id);
  await refreshFeed(ctx.mockFeed);
  return { ctx, id, voters };
}

describe("M-16: yearly inflation cap", function () {
  it("exposes the setting and an untouched year", async function () {
    const { dao } = await deployDaoFixture();
    expect((await dao.yearlyMintCapBps()).toString()).to.equal("500");
    const s = await dao.yearlyMintState();
    expect(s.minted.toString()).to.equal("0");
    expect(s.remaining.toString()).to.equal(E18.mul(50_000_000).toString());
  });

  it("rejects an invalid cap setting at deployment", async function () {
    await expectError(deployDaoFixture({ settings: { yearlyMintCapBps: 0 } }), "InvalidSettings");
    await expectError(deployDaoFixture({ settings: { yearlyMintCapBps: 10001 } }), "InvalidSettings");
  });

  it("a conversion over the allowance reverts; a smaller one passes and is counted", async function () {
    const { ctx, id } = await setup();
    const { dao } = ctx;
    const remainingUsd = (await dao.getExchangeState(id)).remaining;
    await expectError(dao.exchangeInvUsdForInv(id, remainingUsd), "InflationCapReached");
    // find a conversion that fits: INV minted = amount * 1e18 / price
    const part = remainingUsd.div(10);
    const before = await dao.balanceOf(ctx.deployer.address);
    await dao.exchangeInvUsdForInv(id, part);
    const got = (await dao.balanceOf(ctx.deployer.address)).sub(before);
    const s = await dao.yearlyMintState();
    expect(s.minted.toString()).to.equal(got.toString());
    expect(s.remaining.toString()).to.equal(CAP.sub(got).toString());
  });

  it("blocks conversion and PoDD at the cap, and the next year allows both again", async function () {
    const { ctx, id, voters } = await setup();
    const { dao, fundingMgr } = ctx;
    const remainingUsd = (await dao.getExchangeState(id)).remaining;
    // Use up the allowance except for a sliver
    const probe = remainingUsd.div(10);
    const before = await dao.balanceOf(ctx.deployer.address);
    await dao.exchangeInvUsdForInv(id, probe);
    const perUnit = (await dao.balanceOf(ctx.deployer.address)).sub(before);
    const fits = CAP.div(perUnit).toNumber(); // how many probes fit in a year
    expect(fits).to.be.greaterThan(1);
    for (let i = 1; i < fits; i++) {
      await increaseTime(24 * 3600 + 1);
      await refreshFeed(ctx.mockFeed);
      await dao.exchangeInvUsdForInv(id, probe);
    }
    // The next probe does not fit
    await increaseTime(24 * 3600 + 1);
    await refreshFeed(ctx.mockFeed);
    await expectError(dao.exchangeInvUsdForInv(id, probe), "InflationCapReached");
    // PoDD claims also wait (voter reward is larger than the sliver left)
    const left = (await dao.yearlyMintState()).remaining;
    const reward = await fundingMgr.getVotingReward(id, voters[0].address);
    expect(reward.gt(left)).to.equal(true);
    await expectError(fundingMgr.connect(voters[0]).claimReward(id), "InflationCapReached");

    // Next year: both work again, and the claim stayed claimable
    await increaseTime(365 * 24 * 3600);
    await refreshFeed(ctx.mockFeed);
    expect((await dao.yearlyMintState()).minted.toString()).to.equal("0");
    await dao.exchangeInvUsdForInv(id, probe);
    await fundingMgr.connect(voters[0]).claimReward(id);
    expect((await dao.balanceOf(voters[0].address)).gt(E18.mul(25_000_000))).to.equal(true);
  });
});
