const { ethers } = require("hardhat");
const { expect } = require("chai");
const F = require("./fixtures");

const HOUR = 3600;
const DAY = 24 * HOUR;
const usd = (n) => ethers.BigNumber.from(n).mul(1e6);

/// RV09 LATECUT (FND-3): late against-ballots that cut the raise of a passing request extend the vote.
/// 2,000 INV at $1,000 is worth far more than the per-ballot cap, so every such leg counts exactly a tenth of the soft cap.
describe("RV09 LATECUT: a late cut of the raised amount extends the deadline", function () {
  // $10,000 raised by 100 ballots of $100 (soft cap $1,000, hard cap $10,000).
  async function raised10k(against) {
    const ctx = await F.deployDaoFixture();
    const id = await F.openFundingRequest(ctx, { softCapAmount: usd(1000), hardCapAmount: usd(10000) });
    const forW = await F.makeVoters(ctx, 100, "2000", "for");
    const agW = await F.makeVoters(ctx, against, "2000", "ag");
    for (const w of forW) await F.castVote(ctx.fundingMgr, w, id, w.address, true);
    const deadline = await F.deadlineOf(ctx.fundingMgr, id);
    const s = { ...ctx, id, agW, deadline, next: 0 };
    /// Cast `n` further against-ballots; returns the positions (1-based) of those that extended the deadline.
    s.cut = async (n) => {
      const extendedAt = [];
      for (let i = 1; i <= n; i++) {
        const w = agW[s.next++];
        const rc = await (await F.castVote(ctx.fundingMgr, w, id, w.address, false)).wait();
        if (F.eventsOf(ctx.fundingMgr, rc, "FundingDeadlineExtended").length) extendedAt.push(i);
      }
      return extendedAt;
    };
    s.used = async () => (await ctx.fundingMgr.extensionUsed(id)).toNumber();
    s.raised = async () => (await ctx.fundingMgr.raisedAmount(id)).toNumber();
    s.fresh = async () => (await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await F.now())).wait();
    s.toLate = async (before = 600) => {
      await F.timeTo((await F.deadlineOf(ctx.fundingMgr, id)) - before);
      await s.fresh();
    };
    return s;
  }

  it("90 small ballots cutting $10,000 to $1,000 in the last ten minutes extend the vote by an hour", async () => {
    const s = await raised10k(91);
    await s.toLate(600);
    expect(await s.raised()).to.equal(10000e6);
    // The 11th ballot is the first to put the raise more than 10% below $10,000. The later ones fall before the new
    // last hour, so they do not extend again.
    expect(await s.cut(90)).to.deep.equal([11]);
    expect(await s.raised()).to.equal(1000e6);
    expect(await s.used()).to.equal(HOUR);
    expect(await F.deadlineOf(s.fundingMgr, s.id)).to.equal(s.deadline + HOUR);

    // The lock still covers the latest possible close.
    await F.timeTo(s.deadline + DAY - 60);
    const w = s.agW[89];
    await F.expectError(s.dao.connect(w).transfer(s.deployer.address, 1), "TokensLocked");
  });

  it("a total cut of 9% or of exactly 10% does not extend; anything more does", async () => {
    const s = await raised10k(11);
    await s.toLate();
    expect(await s.cut(9)).to.deep.equal([]);
    expect(await s.raised()).to.equal(9100e6);
    expect(await s.cut(1)).to.deep.equal([]);
    expect(await s.raised()).to.equal(9000e6);
    expect(await s.used()).to.equal(0);
    expect((await s.fundingMgr.lateCutReference(s.id)).toNumber()).to.equal(10000e6);
    expect(await s.cut(1)).to.deep.equal([1]);
    expect(await s.used()).to.equal(HOUR);
    expect((await s.fundingMgr.lateCutReference(s.id)).toNumber()).to.equal(0);
  });

  it("an increase does not extend, and raises the amount the cut is measured from", async () => {
    const s = await raised10k(12);
    // Bring the raise well under the hard cap before the last hour.
    expect(await s.cut(10)).to.deep.equal([]);
    const late = await F.makeVoters(s, 2, "2000", "late");
    await s.toLate();
    for (const w of late) await F.castVote(s.fundingMgr, w, s.id, w.address, true);
    expect(await s.raised()).to.equal(9200e6);
    expect(await s.used()).to.equal(0);
    // The highest amount seen just before a ballot of this window: the second in-favour ballot saw $9,100.
    expect((await s.fundingMgr.lateCutReference(s.id)).toNumber()).to.equal(9100e6);
  });

  it("a cut made before the last hour does not count", async () => {
    const s = await raised10k(37);
    await s.toLate(2 * HOUR);
    expect(await s.cut(30)).to.deep.equal([]);
    await s.toLate();
    // $7,000 to $6,300 is exactly 10% of what the last hour started with.
    expect(await s.cut(7)).to.deep.equal([]);
    expect(await s.used()).to.equal(0);
  });

  it("after an extension the reference starts again, and a further cut of more than 10% extends again", async () => {
    const s = await raised10k(30);
    await s.toLate();
    expect(await s.cut(11)).to.deep.equal([11]); // $8,900
    // Before the new last hour: not counted in it.
    expect(await s.cut(2)).to.deep.equal([]); // $8,700
    await F.timeTo(s.deadline + 60);
    await s.fresh();
    // $8,700 to $7,900 is 9.2%; the old $10,000 must not be used.
    expect(await s.cut(8)).to.deep.equal([]);
    expect((await s.fundingMgr.lateCutReference(s.id)).toNumber()).to.equal(8700e6);
    expect(await s.cut(1)).to.deep.equal([1]); // $7,800
    expect(await s.used()).to.equal(2 * HOUR);
    expect(await F.deadlineOf(s.fundingMgr, s.id)).to.equal(s.deadline + 2 * HOUR);
  });

  it("the extension leaves the reward stages counted from the same start", async () => {
    const s = await raised10k(13);
    const start = s.deadline - 3 * DAY;
    await s.toLate();
    expect(await s.cut(11)).to.deep.equal([11]);
    expect((await F.deadlineOf(s.fundingMgr, s.id)) - 3 * DAY - (await s.used())).to.equal(start);
    await s.cut(1);
    expect((await s.fundingMgr.rewardShareAtVote(s.id, s.agW[0].address)).toNumber()).to.equal(50);
    expect((await s.fundingMgr.rewardShareAtVote(s.id, s.agW[11].address)).toNumber()).to.equal(50);
  });

  it("nothing extends once the 24 hours are used", async () => {
    const ctx = await F.deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await F.openFundingRequest(ctx, { softCapAmount: usd(1000), hardCapAmount: usd(10000) });
    const w = await F.makeVoters(ctx, 47, "2000", "cap");
    let n = 0;
    const vote = async (inFavor) => {
      const v = w[n++];
      await F.castVote(fundingMgr, v, id, v.address, inFavor);
    };
    const toLate = async () => {
      await F.timeTo((await F.deadlineOf(fundingMgr, id)) - 600);
      await (await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await F.now())).wait();
    };
    for (let i = 0; i < 10; i++) await vote(true); // exactly the soft cap
    // 24 flips, one in each new last hour, use the whole allowance.
    for (let i = 0; i < 24; i++) {
      await toLate();
      await vote(i % 2 === 1);
    }
    expect((await fundingMgr.extensionUsed(id)).toNumber()).to.equal(DAY);
    const closing = await F.deadlineOf(fundingMgr, id);
    await toLate();
    for (let i = 0; i < 10; i++) await vote(true); // $2,000
    for (let i = 0; i < 3; i++) await vote(false); // a 15% cut
    expect((await fundingMgr.raisedAmount(id)).toNumber()).to.equal(1700e6);
    expect((await fundingMgr.extensionUsed(id)).toNumber()).to.equal(DAY);
    expect(await F.deadlineOf(fundingMgr, id)).to.equal(closing);
  });
});
