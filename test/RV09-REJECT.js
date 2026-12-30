// RV09 REJECT: the E-CEO releases OR rejects within the release window. A late rejection would take the
// reward that in-favour voters keep on a lapse.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixtures");
const { expectError, increaseTime, timeTo, now } = F;

const HOUR = 3600;
const DAY = 24 * HOUR;
const VETOED = 5;
const reason = ethers.utils.formatBytes32String("no");

describe("RV09 REJECT: no rejection after the release window", () => {
  let ctx, gov, fundingMgr, deployer, funders, ids;

  const refresh = async () => (await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now())).wait();
  const reject = (id, ceo = deployer) => fundingMgr.connect(ceo).rejectFundingRequest(id, reason);

  beforeEach(async () => {
    ctx = await F.deployDaoFixture();
    ({ gov, fundingMgr, deployer } = ctx);
    funders = await F.makeVoters(ctx, 10, "3000", "reject-funder");
    ids = [];
    for (let i = 0; i < 2; i++) {
      const id = await F.openFundingRequest(ctx);
      for (const v of funders) await F.castVote(fundingMgr, v, id, v.address, true);
      ids.push(id);
    }
    for (const id of ids) await F.toAfterVoting(fundingMgr, id);
  });

  it("works inside the window; after it reverts and the in-favour voters are paid", async () => {
    const deadline = await F.deadlineOf(fundingMgr, ids[1]);
    await timeTo(deadline + 7 * DAY - HOUR);
    await reject(ids[0]);
    expect(await fundingMgr.fundingRejected(ids[0])).to.equal(true);

    await timeTo(deadline + 7 * DAY + 1);
    await expectError(reject(ids[1]), "ReleaseWindowClosed");
    await fundingMgr.finalizeFundingRequest(ids[1]);
    expect(await fundingMgr.fundingStatus(ids[1])).to.equal(VETOED);
    expect(await fundingMgr.fundingRejected(ids[1])).to.equal(false);

    await refresh();
    const w = funders[0];
    const reward = await fundingMgr.getVotingReward(ids[1], w.address);
    expect(reward.gt(0)).to.equal(true);
    const before = await ctx.dao.balanceOf(w.address);
    await fundingMgr.connect(w).claimReward(ids[1]);
    expect((await ctx.dao.balanceOf(w.address)).sub(before).eq(reward)).to.equal(true);
    await expectError(fundingMgr.connect(w).claimReward(ids[0]), "VoteMismatch");
  });

  it("does not count the time in which no E-CEO could act, as for a release", async () => {
    const [candidate] = await F.makeVoters(ctx, 1, "200", "reject-candidate");
    const [voter] = await F.makeVoters(ctx, 1, "5", "reject-voter");
    await ctx.verify(candidate.address);

    // Two days of the window pass, then the seat is empty, then a successor waits for activation.
    await timeTo((await F.deadlineOf(fundingMgr, ids[1])) + 2 * DAY);
    for (const e of ctx.signers.slice(1)) {
      if ((await gov.currentCeo()) === ethers.constants.AddressZero) break;
      await gov.connect(e).voteToRemoveCeo();
    }
    await increaseTime(10 * DAY);
    await refresh();
    await ctx.dao.connect(candidate).approve(ctx.dao.address, ethers.utils.parseEther("1"));
    await gov.connect(candidate).applyForCeo();
    const app = (await gov.nextCeoApplicationId()).toNumber() - 1;
    await F.endorseCeo(ctx, app);
    await gov.connect(voter).voteOnCeoByUser(app, true, voter.address);
    await timeTo((await gov.ceoApplicationDeadline(app)).toNumber());
    await gov.finalizeCeoVote(app);
    await timeTo((await gov.electedCeoTimestamp()).toNumber() + 15 * DAY);
    await gov.activateElectedCeo();

    const activatedAt = await now();
    await timeTo(activatedAt + 5 * DAY - HOUR);
    await reject(ids[0], candidate);
    await timeTo(activatedAt + 5 * DAY + HOUR);
    await expectError(reject(ids[1], candidate), "ReleaseWindowClosed");
  });
});
