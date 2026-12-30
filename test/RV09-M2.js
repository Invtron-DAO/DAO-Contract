const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, makeVoters, endorseCeo, expectError, timeTo, now, increaseTime } = require("./fixtures");

const HOUR = 3600;
const PERIOD = 72 * HOUR;
const PENDING = 0, ACTIVE = 1, SUCCEEDED = 2, DEFEATED = 3;

describe("RV09 M2: one E-CEO election at a time", function () {
  this.timeout(600000);

  async function setup(n = 2) {
    const ctx = await deployDaoFixture();
    const candidates = await makeVoters(ctx, n, "100", "m2-cand");
    for (const c of candidates) await ctx.verify(c.address);
    return { ...ctx, candidates };
  }

  async function apply(ctx, c) {
    await ctx.dao.connect(c).approve(ctx.dao.address, ethers.utils.parseUnits("1", 18));
    await ctx.gov.connect(c).applyForCeo();
    return (await ctx.gov.nextCeoApplicationId()).toNumber() - 1;
  }

  const statusOf = async (ctx, id) => (await ctx.gov.ceoApplications(id)).status;
  const deadlineOf = async (ctx, id) => (await ctx.gov.ceoApplicationDeadline(id)).toNumber();
  const endorser = (ctx, i) => ctx.signers.concat(ctx.extraEndorsers)[1 + i];
  /// Applying needs a live price after a time jump.
  const freshPrice = async (ctx) => ctx.mockFeed.pushRound(1000n * 10n ** 8n, await now());

  // CEO-3: B (small support) and A (large support) could both be voted on; the large holder's ballot for A locked it
  // out of voting against B, and whichever closed first won.
  it("a second application cannot enter the holder vote while one is running", async function () {
    const ctx = await setup();
    const { gov, candidates: [B, A] } = ctx;
    const b = await apply(ctx, B);
    const a = await apply(ctx, A);
    // one vote short of the threshold on A before B opens
    await gov.connect(endorser(ctx, 0)).voteOnCeoByEndorser(a);
    await endorseCeo(ctx, b);
    expect(await statusOf(ctx, b)).to.equal(ACTIVE);
    expect((await gov.activeCeoElection()).toNumber()).to.equal(b);

    for (let i = 1; i < 26; i++) {
      const e = ctx.signers.concat(ctx.extraEndorsers)[i];
      await expectError(gov.connect(e).voteOnCeoByEndorser(a), "ElectionNotFinalized");
    }
    expect(await statusOf(ctx, a)).to.equal(PENDING);
    const [whale] = await makeVoters(ctx, 1, "1000", "m2-whale");
    await expectError(gov.connect(whale).voteOnCeoByUser(a, true, whale.address), "CeoProposalNotActive");
    await expectError(gov.finalizeCeoVote(a), "CeoProposalNotActiveFinalization");
    // so the whale's one ballot is free to oppose B
    await gov.connect(whale).voteOnCeoByUser(b, false, whale.address);
  });

  it("the waiting application opens after the first is finalised; its earlier votes still count", async function () {
    const ctx = await setup();
    const { gov, candidates: [B, A] } = ctx;
    const b = await apply(ctx, B);
    const a = await apply(ctx, A);
    await gov.connect(endorser(ctx, 0)).voteOnCeoByEndorser(a);
    await endorseCeo(ctx, b);
    await timeTo((await deadlineOf(ctx, b)) + 30 * 24 * HOUR);
    // nobody finalised B: the blocked call says so, and anyone can finalise
    await expectError(gov.connect(endorser(ctx, 1)).voteOnCeoByEndorser(a), "ElectionNotFinalized");
    await gov.connect(A).finalizeCeoVote(b); // no ballots: defeated
    expect(await statusOf(ctx, b)).to.equal(DEFEATED);
    expect((await gov.activeCeoElection()).toNumber()).to.equal(0);

    await gov.connect(endorser(ctx, 1)).voteOnCeoByEndorser(a);
    await gov.connect(endorser(ctx, 2)).voteOnCeoByEndorser(a);
    for (let i = 3; (await statusOf(ctx, a)) === PENDING; i++) await gov.connect(endorser(ctx, i)).voteOnCeoByEndorser(a);
    expect((await gov.activeCeoElection()).toNumber()).to.equal(a);
  });

  it("an elected candidate ends the waiting applications as before", async function () {
    const ctx = await setup();
    const { gov, candidates: [B, A] } = ctx;
    const b = await apply(ctx, B);
    const a = await apply(ctx, A);
    await endorseCeo(ctx, b);
    const [voter] = await makeVoters(ctx, 1, "10", "m2-voter");
    await gov.connect(voter).voteOnCeoByUser(b, true, voter.address);
    await timeTo(await deadlineOf(ctx, b));
    await gov.finalizeCeoVote(b);
    expect(await statusOf(ctx, b)).to.equal(SUCCEEDED);
    await gov.connect(endorser(ctx, 0)).voteOnCeoByEndorser(a); // stale: closes it
    expect(await statusOf(ctx, a)).to.equal(DEFEATED);
    expect((await gov.activeCeoElection()).toNumber()).to.equal(0);
    expect((await gov.activeCeoApplication(A.address)).toNumber()).to.equal(0);
  });

  it("a Pending application keeps its 72 hours across elections", async function () {
    const ctx = await setup(3);
    const { gov, candidates: [B, C, A] } = ctx;
    const b = await apply(ctx, B);
    const c = await apply(ctx, C);
    const a = await apply(ctx, A);
    const appliedA = (await gov.ceoApplications(a)).deadline.toNumber() - PERIOD;
    let ran = 0;
    let usedBefore = 0; // time A's clock ran before the current election
    let last = appliedA;
    for (const [id, gap] of [[b, 10 * HOUR], [c, 20 * HOUR]]) {
      await increaseTime(gap);
      await endorseCeo(ctx, id);
      const opened = (await gov.ceoApplications(id)).deadline.toNumber() - PERIOD;
      usedBefore += opened - last;
      // left unfinalised for a while: the clock stays stopped
      await timeTo(opened + PERIOD + 5 * HOUR);
      await expectError(gov.expireCeoApplication(a), "CeoVotingActive");
      expect((await deadlineOf(ctx, a)) - (await now())).to.equal(PERIOD - usedBefore);
      await gov.finalizeCeoVote(id);
      last = await now();
      ran += last - opened;
      expect(await deadlineOf(ctx, a)).to.equal(appliedA + PERIOD + ran);
    }
    // 1 minute before the moved deadline it can still be endorsed, long after the stored one
    await timeTo((await deadlineOf(ctx, a)) - 60);
    expect(await now()).to.be.greaterThan((await gov.ceoApplications(a)).deadline.toNumber());
    await gov.connect(endorser(ctx, 0)).voteOnCeoByEndorser(a);
    await timeTo(await deadlineOf(ctx, a));
    await expectError(gov.connect(endorser(ctx, 1)).voteOnCeoByEndorser(a), "CeoVotingEnded");
    await gov.expireCeoApplication(a);
    expect(await statusOf(ctx, a)).to.equal(DEFEATED);
  });

  it("an application filed during an election gets its full 72 hours after it", async function () {
    const ctx = await setup();
    const { gov, candidates: [B, A] } = ctx;
    const b = await apply(ctx, B);
    await endorseCeo(ctx, b);
    await increaseTime(30 * HOUR);
    await freshPrice(ctx);
    const a = await apply(ctx, A);
    await timeTo((await deadlineOf(ctx, b)) + 100 * HOUR);
    await gov.finalizeCeoVote(b);
    const left = (await deadlineOf(ctx, a)) - (await now());
    expect(left).to.equal(PERIOD);
  });

  it("an application that had expired before an election is not revived by it", async function () {
    const ctx = await setup();
    const { gov, candidates: [B, A] } = ctx;
    const a = await apply(ctx, A);
    await increaseTime(PERIOD);
    await freshPrice(ctx);
    const b = await apply(ctx, B);
    await endorseCeo(ctx, b);
    await expectError(gov.expireCeoApplication(a + 1), "CeoProposalNotPending");
    await timeTo((await deadlineOf(ctx, b)) + 500 * HOUR);
    await gov.finalizeCeoVote(b);
    await expectError(gov.connect(endorser(ctx, 0)).voteOnCeoByEndorser(a), "CeoVotingEnded");
    await gov.expireCeoApplication(a);
    expect(await statusOf(ctx, a)).to.equal(DEFEATED);
  });
});
