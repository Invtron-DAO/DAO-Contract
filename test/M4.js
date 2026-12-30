const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, timeTo } = require("./fixtures");

// Keep the mock feed fresh across time jumps (24-hour staleness limit).
async function freshFeed(ctx) {
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
}

async function deadlineOf(m, id) {
  return (await m.fundingRequests(id)).deadline.toNumber();
}

// Soft cap 10 micro-dollars: every ballot is capped at 10% = 1, so all ballots weigh the same.
// With 11 early "for" ballots, raised = 11 - against; it passes while against <= 1.
async function setup() {
  const ctx = await deployDaoFixture();
  const id = await openFundingRequest(ctx, { softCapAmount: 10, hardCapAmount: 1000 });
  const early = await makeVoters(ctx, 11, "100", "early");
  for (const w of early) await castVote(ctx.fundingMgr, w, id, w.address, true);
  return { ctx, id };
}

describe("M-4: anti-sniping for funding votes", function () {
  it("a result-flipping ballot in the last hour extends the deadline by 1 hour", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr } = ctx;
    const [a1, a2] = await makeVoters(ctx, 2, "100", "late");
    await castVote(fundingMgr, a1, id, a1.address, false); // 11 - 1 = 10: still passes
    const d0 = await deadlineOf(fundingMgr, id);
    await timeTo(d0 - 1800);
    await freshFeed(ctx);
    await freshFeed(ctx);
    const rc = await (await castVote(fundingMgr, a2, id, a2.address, false)).wait(); // 11 - 2 = 9: flips to failed
    expect(rc.events.filter((e) => e.event === "FundingDeadlineExtended").length).to.equal(1);
    expect(await deadlineOf(fundingMgr, id)).to.equal(d0 + 3600);
    expect((await fundingMgr.extensionUsed(id)).toNumber()).to.equal(3600);
  });

  it("a late ballot that does not flip the result does not extend", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr } = ctx;
    const d0 = await deadlineOf(fundingMgr, id);
    await timeTo(d0 - 1800);
    await freshFeed(ctx);
    const [f] = await makeVoters(ctx, 1, "100", "latefor");
    await castVote(fundingMgr, f, id, f.address, true); // still passes
    expect(await deadlineOf(fundingMgr, id)).to.equal(d0);
  });

  it("a flip earlier than the last hour does not extend", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr } = ctx;
    const d0 = await deadlineOf(fundingMgr, id);
    await timeTo(d0 - 7200);
    await freshFeed(ctx);
    const [a1, a2] = await makeVoters(ctx, 2, "100", "early-against");
    await castVote(fundingMgr, a1, id, a1.address, false);
    await castVote(fundingMgr, a2, id, a2.address, false); // flips
    expect(await deadlineOf(fundingMgr, id)).to.equal(d0);
  });

  it("total extension is capped at 24 hours", async function () {
    const { ctx, id } = await setup();
    const { fundingMgr } = ctx;
    const d0 = await deadlineOf(fundingMgr, id);
    const against = await makeVoters(ctx, 27, "100", "ag");
    const pro = await makeVoters(ctx, 27, "100", "pr");
    await castVote(fundingMgr, against[0], id, against[0].address, false); // 11 - 1: passes
    // Each pair flips: against -> fails, for -> passes again.
    for (let i = 1; i < 26; i++) {
      await timeTo((await deadlineOf(fundingMgr, id)) - 600);
      await freshFeed(ctx);
      await castVote(fundingMgr, against[i], id, against[i].address, false);
      await timeTo((await deadlineOf(fundingMgr, id)) - 600);
      await freshFeed(ctx);
      await castVote(fundingMgr, pro[i], id, pro[i].address, true);
    }
    expect((await fundingMgr.extensionUsed(id)).toNumber()).to.equal(24 * 3600);
    expect(await deadlineOf(fundingMgr, id)).to.equal(d0 + 24 * 3600);
  });
});
