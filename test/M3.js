const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, toAfterVoting, expectError, timeTo } = require("./fixtures");

const USD = (n) => n * 1e6;
const podd = (usd6) =>
  ethers.BigNumber.from(usd6).mul(22).mul(ethers.BigNumber.from(10).pow(28)).div(ethers.utils.parseUnits("1000", 18));

// Soft cap $10 -> every ballot is worth $1 (10% of the soft cap).
async function claimAll(dao, fundingMgr, id, voters) {
  let sum = ethers.BigNumber.from(0);
  for (const v of voters) {
    const before = await dao.balanceOf(v.address);
    await fundingMgr.connect(v).claimReward(id);
    sum = sum.add((await dao.balanceOf(v.address)).sub(before));
  }
  return sum;
}

describe("M-3: PoDD cap per request", function () {
  it("an oversubscribed passed request pays at most the PoDD share of the raised amount", async function () {
    const ctx = await deployDaoFixture({ minForVoters: 3 });
    const { fundingMgr, dao, deployer } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
    const pro = await makeVoters(ctx, 11, "10", "pro");
    const con = await makeVoters(ctx, 1, "10", "con");
    for (const v of pro) await castVote(fundingMgr, v, id, v.address, true);
    await castVote(fundingMgr, con[0], id, con[0].address, false);
    await toAfterVoting(fundingMgr, id);
    await timeTo((await fundingMgr.fundingRequests(id)).deadline.toNumber() + 7 * 24 * 3600 + 1);
    await fundingMgr.finalizeFundingRequest(id); // release window lapsed -> Vetoed: in-favour voters paid

    const each = podd(USD(1)).mul(USD(10)).div(USD(11)); // uncapped x cap / total
    expect((await fundingMgr.getVotingReward(id, pro[0].address)).toString()).to.equal(each.toString());
    const paid = await claimAll(dao, fundingMgr, id, pro);
    expect(paid.toString()).to.equal(each.mul(11).toString());
    expect(paid.lte(podd(USD(10)))).to.equal(true);
  });

  it("an undersubscribed request is not scaled", async function () {
    const ctx = await deployDaoFixture({ minForVoters: 3 });
    const { fundingMgr, deployer } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
    const pro = await makeVoters(ctx, 10, "10", "pro");
    for (const v of pro) await castVote(fundingMgr, v, id, v.address, true);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.connect(deployer).releaseFundingRequest(id);
    await fundingMgr.mintTokensForFundingRequest(id);
    expect((await fundingMgr.getVotingReward(id, pro[0].address)).toString()).to.equal(podd(USD(1)).toString());
  });

  it("a junk Defeated request with few voters pays nothing", async function () {
    const ctx = await deployDaoFixture({ minForVoters: 3 });
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
    const con = await makeVoters(ctx, 2, "10", "con");
    for (const v of con) await castVote(fundingMgr, v, id, v.address, false);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);
    expect((await fundingMgr.totalVoterCount(id)).toNumber()).to.equal(2);
    expect((await fundingMgr.getVotingReward(id, con[0].address)).toString()).to.equal("0");
    await expectError(fundingMgr.connect(con[0]).claimReward(id), "VoteMismatch");
  });

  it("with enough voters a Defeated request pays pro rata, capped at the soft cap share", async function () {
    const ctx = await deployDaoFixture({ minForVoters: 3 });
    const { fundingMgr, dao } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
    const con = await makeVoters(ctx, 12, "10", "con");
    const pro = await makeVoters(ctx, 10, "10", "pro"); // $10: the in-favour side reaches the soft cap
    for (const v of pro) await castVote(fundingMgr, v, id, v.address, true);
    for (const v of con) await castVote(fundingMgr, v, id, v.address, false);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);
    expect((await fundingMgr.totalVoterCount(id)).toNumber()).to.equal(22);
    const each = podd(USD(1)).mul(USD(10)).div(USD(12));
    const paid = await claimAll(dao, fundingMgr, id, con);
    expect(paid.toString()).to.equal(each.mul(12).toString());
    expect(paid.lte(podd(USD(10)))).to.equal(true);
  });

  it("the delegate's own-power reward is scaled the same way", async function () {
    const ctx = await deployDaoFixture({ minForVoters: 3 });
    const { fundingMgr, dao } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
    const con = await makeVoters(ctx, 11, "10", "con");
    const pro = await makeVoters(ctx, 10, "10", "pro"); // $10: the in-favour side reaches the soft cap
    for (const v of pro) await castVote(fundingMgr, v, id, v.address, true);
    for (const v of con) await castVote(fundingMgr, v, id, v.address, false);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);
    // total correct power is $11, cap $10: a leg worth $1 pays 10/11 of its uncapped reward
    expect((await fundingMgr.getVotingReward(id, con[0].address)).toString())
      .to.equal(podd(USD(1)).mul(10).div(11).toString());
    void dao;
  });
});
