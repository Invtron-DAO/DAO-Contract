const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, makeVoters, endorseCeo, timeTo, now, increaseTime } = require("./fixtures");

const PERIOD = 72 * 3600;
const SUCCEEDED = 2, DEFEATED = 3;
const USD100 = 10n ** 20n;
const units = (v) => ethers.utils.parseUnits(v, 18);

// TOK-2 / CEO-4 / ECO-5 / INT-3: 200 wallets holding 1 wei met the 200-voter quorum. At $1,000 / INV, $100 is 0.1 INV.
describe("RV09 M1: only a ballot worth the minimum counts toward the election quorum", function () {
  this.timeout(600000);

  async function openElection(settings) {
    const ctx = await deployDaoFixture({ settings: { minCeoVoteValueUsd: USD100, ...settings } });
    const [cand] = await makeVoters(ctx, 1, "100", "m1-cand");
    await ctx.verify(cand.address);
    await ctx.dao.connect(cand).approve(ctx.dao.address, units("1"));
    await ctx.gov.connect(cand).applyForCeo();
    await endorseCeo(ctx, 1);
    return { ...ctx, cand };
  }

  const vote = (ctx, w, inFavor = true) => ctx.gov.connect(w).voteOnCeoByUser(1, inFavor, w.address);
  const count = async (ctx) => (await ctx.gov.ceoVoterCount(1)).toNumber();

  async function finish(ctx) {
    await timeTo((await ctx.gov.ceoApplications(1)).deadline.toNumber());
    await ctx.gov.finalizeCeoVote(1);
    return (await ctx.gov.ceoApplications(1)).status;
  }

  it("exposes the setting and rejects zero", async function () {
    const ctx = await deployDaoFixture({ settings: { minCeoVoteValueUsd: USD100 } });
    expect((await ctx.gov.MIN_CEO_VOTE_VALUE_USD()).toString()).to.equal(USD100.toString());
    let failed = false;
    try { await deployDaoFixture({ settings: { minCeoVoteValueUsd: 0 } }); } catch (e) { failed = true; }
    expect(failed).to.equal(true);
  });

  it("200 wallets holding 1 wei no longer meet the quorum", async function () {
    const ctx = await openElection({ minCeoVoters: 200 });
    const dust = await makeVoters(ctx, 200, "0.000000000000000001", "m1-dust");
    for (const w of dust) await vote(ctx, w);
    expect(await count(ctx)).to.equal(0);
    expect((await ctx.gov.ceoApplications(1)).userVotesFor.toNumber()).to.equal(200);
    expect(await finish(ctx)).to.equal(DEFEATED);
    expect(await ctx.gov.electedCeo()).to.equal(ethers.constants.AddressZero);
  });

  it("200 wallets at the minimum do", async function () {
    const ctx = await openElection({ minCeoVoters: 200 });
    const holders = await makeVoters(ctx, 200, "0.1", "m1-holder");
    for (const w of holders) await vote(ctx, w);
    expect(await count(ctx)).to.equal(200);
    expect(await finish(ctx)).to.equal(SUCCEEDED);
    expect(await ctx.gov.electedCeo()).to.equal(ctx.cand.address);
  });

  it("a ballot below the minimum still adds its INV to the tally, on both sides", async function () {
    const ctx = await openElection();
    const [atMin] = await makeVoters(ctx, 1, "0.1", "m1-at");
    const [below, against] = await makeVoters(ctx, 2, "0.099999999999999999", "m1-below");
    await vote(ctx, below);
    await vote(ctx, against, false);
    expect(await count(ctx)).to.equal(0);
    await vote(ctx, atMin);
    expect(await count(ctx)).to.equal(1);
    const app = await ctx.gov.ceoApplications(1);
    expect(app.userVotesFor.toString()).to.equal(units("0.199999999999999999").toString());
    expect(app.userVotesAgainst.toString()).to.equal(units("0.099999999999999999").toString());
  });

  it("the value follows the current price", async function () {
    const ctx = await openElection();
    await increaseTime(2 * 3600);
    await ctx.mockFeed.pushRound(2000n * 10n ** 8n, (await now()) - 3600);
    const [half] = await makeVoters(ctx, 1, "0.05", "m1-half"); // $100 at $2,000
    await vote(ctx, half);
    expect(await count(ctx)).to.equal(1);
  });

  it("with a dead feed the last accepted price is used and the election goes on", async function () {
    const ctx = await openElection();
    const [atMin] = await makeVoters(ctx, 1, "0.1", "m1-dead-at");
    const [below] = await makeVoters(ctx, 1, "0.099999999999999999", "m1-dead-below");
    await increaseTime(25 * 3600); // past maxPriceAge: no readable price
    let dead = false;
    try { await ctx.dao.getLatestUsdPrice(); } catch (e) { dead = true; }
    expect(dead).to.equal(true);
    await vote(ctx, below);
    expect(await count(ctx)).to.equal(0);
    await vote(ctx, atMin);
    expect(await count(ctx)).to.equal(1);
    expect(await finish(ctx)).to.equal(SUCCEEDED);
  });
});
