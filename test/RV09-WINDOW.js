// RV09 WINDOW: the release window does not run while no E-CEO can act (seat empty or successor Elected), and the
// outgoing E-CEO cannot release or reject during a handover.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixtures");
const { expectError, increaseTime, timeTo, now } = F;

const HOUR = 3600;
const DAY = 24 * HOUR;
const DELAY = 15 * DAY;
const ACTIVE = 1;
const EXECUTED = 4;
const VETOED = 5;
const reason = ethers.utils.formatBytes32String("no");

describe("RV09 WINDOW: the release window pauses while no E-CEO can act", () => {
  let ctx, gov, fundingMgr, deployer, candidate, voter, ids;

  const refresh = async () => ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
  const status = (id) => fundingMgr.fundingStatus(id);
  const release = (id, ceo = deployer) => fundingMgr.connect(ceo).releaseFundingRequest(id);
  const reject = (id, ceo = deployer) => fundingMgr.connect(ceo).rejectFundingRequest(id, reason);
  const finalize = (id) => fundingMgr.finalizeFundingRequest(id);

  beforeEach(async () => {
    ctx = await F.deployDaoFixture();
    ({ gov, fundingMgr, deployer } = ctx);
    [candidate] = await F.makeVoters(ctx, 1, "200", "window-candidate");
    [voter] = await F.makeVoters(ctx, 1, "5", "window-voter");
    await ctx.verify(candidate.address);
    ids = [];
  });

  /// `n` requests that pass, each past its voting deadline.
  async function passedRequests(n) {
    const funders = await F.makeVoters(ctx, 10, "3000", "window-funder");
    for (let i = 0; i < n; i++) {
      const id = await F.openFundingRequest(ctx);
      for (const v of funders) await fundingMgr.connect(v).voteOnFundingByUser(id, true, v.address);
      ids.push(id);
    }
    for (const id of ids) await F.toAfterVoting(fundingMgr, id);
    await refresh();
  }

  async function removeCeo() {
    const term = await gov.ceoTerm();
    for (const e of ctx.signers.slice(1)) {
      if ((await gov.currentCeo()) === ethers.constants.AddressZero) break;
      await gov.connect(e).voteToRemoveCeo();
    }
    expect(await gov.currentCeo()).to.equal(ethers.constants.AddressZero);
    expect((await gov.ceoTerm()).eq(term)).to.equal(true);
  }

  async function elect() {
    await refresh();
    await ctx.dao.connect(candidate).approve(ctx.dao.address, ethers.utils.parseEther("1"));
    await gov.connect(candidate).applyForCeo();
    const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
    await F.endorseCeo(ctx, id);
    await gov.connect(voter).voteOnCeoByUser(id, true, voter.address);
    await timeTo((await gov.ceoApplicationDeadline(id)).toNumber());
    await gov.finalizeCeoVote(id);
    expect(await gov.electedCeo()).to.equal(candidate.address);
  }

  async function activate() {
    await timeTo((await gov.electedCeoTimestamp()).toNumber() + DELAY);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(candidate.address);
  }

  it("a passed request is not vetoed during a vacancy (PoC funding B)", async () => {
    const id = await F.openFundingRequest(ctx);
    for (const v of await F.makeVoters(ctx, 10, "3000", "vac")) {
      await fundingMgr.connect(v).voteOnFundingByUser(id, true, v.address);
    }
    await removeCeo(); // during the vote
    await F.toAfterVoting(fundingMgr, id);
    await expectError(release(id), "OnlyCeo");
    await increaseTime(7 * DAY + 1);
    await expectError(finalize(id), "FundingProposalPassed");
    await increaseTime(60 * DAY);
    await expectError(finalize(id), "FundingProposalPassed");
    expect(await status(id)).to.equal(ACTIVE);

    // The next E-CEO has the whole window from its activation.
    await elect();
    await activate();
    await increaseTime(7 * DAY - HOUR);
    await expectError(finalize(id), "FundingProposalPassed");
    await release(id, candidate);
    await fundingMgr.mintTokensForFundingRequest(id);
    expect(await status(id)).to.equal(EXECUTED);
  });

  it("with 2 days used before a removal the next E-CEO has 5 days, then it lapses", async () => {
    await passedRequests(2);
    const deadline = await F.deadlineOf(fundingMgr, ids[1]);
    await timeTo(deadline + 2 * DAY);
    await removeCeo();
    await increaseTime(10 * DAY);
    await elect();
    await activate();
    const activatedAt = await now();
    await timeTo(activatedAt + 5 * DAY - HOUR);
    await refresh();
    await release(ids[0], candidate);
    await timeTo(activatedAt + 5 * DAY + HOUR);
    await expectError(release(ids[1], candidate), "ReleaseWindowClosed");
    await finalize(ids[1]);
    expect(await status(ids[1])).to.equal(VETOED);
    expect(await fundingMgr.fundingRejected(ids[1])).to.equal(false);
  });

  it("the outgoing E-CEO cannot release or reject during the handover; the successor decides", async () => {
    await passedRequests(2);
    await elect();
    for (const id of ids) {
      await expectError(release(id), "CeoHandoverFreeze");
      await expectError(reject(id), "CeoHandoverFreeze");
      await expectError(release(id, candidate), "OnlyCeo");
    }
    await increaseTime(8 * DAY);
    await expectError(finalize(ids[0]), "FundingProposalPassed");
    await activate();
    await release(ids[0], candidate);
    await reject(ids[1], candidate);
    expect(await status(ids[1])).to.equal(VETOED);
  });

  it("after a voided election the sitting E-CEO resumes with the days that were left", async () => {
    await passedRequests(2);
    await timeTo((await F.deadlineOf(fundingMgr, ids[1])) + 3 * DAY);
    await elect(); // about 3 days after the 3 already used
    const usedBefore = (await gov.electedCeoTimestamp()).toNumber() - (await F.deadlineOf(fundingMgr, ids[1]));
    await increaseTime(10 * DAY);
    for (const e of ctx.signers.slice(1)) {
      if ((await gov.electedCeo()) === ethers.constants.AddressZero) break;
      await gov.connect(e).voteToVoidElectedCeo();
    }
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
    const resumedAt = await now();
    const left = 7 * DAY - usedBefore;
    expect(left > HOUR).to.equal(true);
    await timeTo(resumedAt + left - HOUR);
    await refresh();
    await release(ids[0]);
    await timeTo(resumedAt + left + HOUR);
    await expectError(release(ids[1]), "ReleaseWindowClosed");
    await finalize(ids[1]);
    expect(await status(ids[1])).to.equal(VETOED);
  });

  it("releasePause adds up separate periods and only counts time after `since`", async () => {
    const start = await now();
    const pause = async (since) => {
      const { paused, pausedNow } = await gov.releasePause(since);
      return [paused.toNumber(), pausedNow];
    };
    expect(await pause(start)).to.deep.equal([0, false]);

    await elect();
    const firstStart = (await gov.electedCeoTimestamp()).toNumber();
    await activate();
    const firstEnd = await now();
    await increaseTime(DAY);
    expect(await pause(start)).to.deep.equal([firstEnd - firstStart, false]);
    expect(await pause(firstStart + HOUR)).to.deep.equal([firstEnd - firstStart - HOUR, false]);
    expect(await pause(firstEnd)).to.deep.equal([0, false]);

    await removeCeo();
    const secondStart = await now();
    await increaseTime(DAY);
    const current = (await now()) - secondStart;
    expect(await pause(start)).to.deep.equal([firstEnd - firstStart + current, true]);
    expect(await pause(secondStart + HOUR)).to.deep.equal([current - HOUR, true]);
    expect(await pause((await now()) + DAY)).to.deep.equal([0, true]);
  });
});
