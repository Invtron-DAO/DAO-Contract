const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo, toAfterVoting, expectError } = require("./fixtures");

const USD = (n) => n * 1e6;
const EXECUTED = 4;
const VETOED = 5;
const DAY = 86400;

// Soft cap $10 -> each ballot is worth $1; 11 for and 1 against passes.
async function setup() {
  const ctx = await deployDaoFixture({ minForVoters: 3 });
  const { fundingMgr } = ctx;
  const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
  const pro = await makeVoters(ctx, 11, "10", "pro");
  const con = await makeVoters(ctx, 1, "10", "con");
  for (const v of pro) await castVote(fundingMgr, v, id, v.address, true);
  await castVote(fundingMgr, con[0], id, con[0].address, false);
  await toAfterVoting(fundingMgr, id);
  return { ctx, id, pro, con: con[0] };
}

async function deadlineOf(m, id) {
  return (await m.fundingRequests(id)).deadline.toNumber();
}

async function freshFeed(ctx) {
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
}

describe("M-5: release window and Vetoed", function () {
  it("the E-CEO can release inside the window, then mint", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, deployer } = ctx;
    expect((await fundingMgr.RELEASE_WINDOW()).toNumber()).to.equal(7 * DAY);
    await timeTo((await deadlineOf(fundingMgr, id)) + 6 * DAY);
    await fundingMgr.connect(deployer).releaseFundingRequest(id);
    await fundingMgr.mintTokensForFundingRequest(id);
    expect((await fundingMgr.fundingRequests(id)).status).to.equal(EXECUTED);
  });

  it("release after the window reverts; mint still requires release; nobody can close early", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, deployer } = ctx;
    const d = await deadlineOf(fundingMgr, id);
    await expectError(fundingMgr.finalizeFundingRequest(id), "FundingProposalPassed");
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingRequestNotApproved");
    await timeTo(d + 7 * DAY + 1);
    await expectError(fundingMgr.connect(deployer).releaseFundingRequest(id), "ReleaseWindowClosed");
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingRequestNotApproved");
  });

  it("anyone closes an unreleased passed request as Vetoed after the window", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, signers } = ctx;
    await timeTo((await deadlineOf(fundingMgr, id)) + 7 * DAY + 1);
    await fundingMgr.connect(signers[5]).finalizeFundingRequest(id);
    expect((await fundingMgr.fundingRequests(id)).status).to.equal(VETOED);
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingProposalNotActiveExecution");
  });

  it("a released request cannot be closed as Vetoed", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, deployer } = ctx;
    await fundingMgr.connect(deployer).releaseFundingRequest(id);
    await timeTo((await deadlineOf(fundingMgr, id)) + 8 * DAY);
    await expectError(fundingMgr.finalizeFundingRequest(id), "FundingProposalPassed");
  });

  it("the E-CEO rejects at once with a reason; others cannot", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, deployer, signers } = ctx;
    const reason = ethers.utils.formatBytes32String("no-agreement");
    await expectError(fundingMgr.connect(signers[5]).rejectFundingRequest(id, reason), "OnlyCeo");
    const rc = await (await fundingMgr.connect(deployer).rejectFundingRequest(id, reason)).wait();
    const ev = rc.events.find((e) => e.event === "FundingRequestRejected");
    expect(ev.args.reason).to.equal(reason);
    expect((await fundingMgr.fundingRequests(id)).status).to.equal(VETOED);
    await expectError(fundingMgr.connect(deployer).rejectFundingRequest(id, reason), "FundingProposalNotActive");
  });

  it("cannot reject a released request", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr, deployer } = ctx;
    await fundingMgr.connect(deployer).releaseFundingRequest(id);
    await expectError(fundingMgr.connect(deployer).rejectFundingRequest(id, ethers.constants.HashZero), "FundingRequestAlreadyApproved");
  });

  it("on Vetoed, in-favour voters claim PoDD and against-voters do not", async function () {
    const { ctx, id, pro, con } = await setup();
    const { fundingMgr, dao } = ctx;
    await timeTo((await deadlineOf(fundingMgr, id)) + 7 * DAY + 1);
    await fundingMgr.finalizeFundingRequest(id); // the release window lapsed
    expect((await fundingMgr.getVotingReward(id, pro[0].address)).gt(0)).to.equal(true);
    expect((await fundingMgr.getVotingReward(id, con.address)).toString()).to.equal("0");
    const before = await dao.balanceOf(pro[0].address);
    await fundingMgr.connect(pro[0]).claimReward(id);
    expect((await dao.balanceOf(pro[0].address)).gt(before)).to.equal(true);
    await expectError(fundingMgr.connect(con).claimReward(id), "VoteMismatch");
  });
});
