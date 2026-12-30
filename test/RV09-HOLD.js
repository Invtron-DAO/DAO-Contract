const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, makeVoters, endorseCeo, expectError, timeTo, now, increaseTime } = require("./fixtures");

const HOUR = 3600;
const DELAY = 360 * HOUR;
const units = (v) => ethers.utils.parseUnits(v, 18);
const HOLDING = units("25"); // $25,000 at $1,000 / INV
const BAR = units("10");

// CEO-10: the $25,000 holding was checked only at application, so it could be borrowed for one transaction.
describe("RV09 HOLD: the E-CEO candidate holding is locked while the candidacy lasts", function () {
  this.timeout(600000);

  let seq = 0;
  async function candidates(ctx, n, amount = "100") {
    const wallets = await makeVoters(ctx, n, amount, `hold-${seq++}`);
    for (const w of wallets) await ctx.verify(w.address);
    return wallets;
  }
  const apply = async (ctx, c) => {
    await ctx.dao.connect(c).approve(ctx.dao.address, units("1"));
    await ctx.gov.connect(c).applyForCeo();
  };
  const lockOf = async (ctx, w) => (await ctx.dao.governanceLock(w.address)).toString();
  const sendAll = async (ctx, w) => ctx.dao.connect(w).transfer(ctx.deployer.address, await ctx.dao.balanceOf(w.address));

  async function expectLocked(ctx, c) {
    expect(await lockOf(ctx, c)).to.equal(HOLDING.toString());
    expect((await ctx.gov.ceoHoldingInv(c.address)).toString()).to.equal(HOLDING.toString());
    await expectError(sendAll(ctx, c), "TokensLocked");
  }
  async function expectFree(ctx, c) {
    expect(await lockOf(ctx, c)).to.equal("0");
    expect((await ctx.gov.ceoHoldingInv(c.address)).toString()).to.equal("0");
    await sendAll(ctx, c);
  }
  /// One ballot for or against application `id` from a fresh wallet, then finalise it.
  async function finish(ctx, id, inFavor) {
    const [v] = await makeVoters(ctx, 1, "1", `hold-voter-${seq++}`);
    await ctx.gov.connect(v).voteOnCeoByUser(id, inFavor, v.address);
    await timeTo((await ctx.gov.ceoApplications(id)).deadline.toNumber());
    await ctx.gov.finalizeCeoVote(id);
  }
  async function elect(ctx, c) {
    await apply(ctx, c);
    await endorseCeo(ctx, 1);
    await finish(ctx, 1, true);
    expect(await ctx.gov.electedCeo()).to.equal(c.address);
  }

  it("borrowed INV cannot be returned after applying", async function () {
    const ctx = await deployDaoFixture();
    const { dao } = ctx;
    const [cand] = await candidates(ctx, 1, "1");
    const [lender] = await makeVoters(ctx, 1, "25", "hold-lender");
    await dao.connect(lender).transfer(cand.address, units("25"));
    await apply(ctx, cand);
    await expectError(dao.connect(cand).transfer(lender.address, units("25")), "TokensLocked");
    await dao.connect(cand).approve(lender.address, units("25"));
    await expectError(dao.connect(lender).transferFrom(cand.address, lender.address, units("25")), "TokensLocked");
    // only what is above the holding (1 INV less the 0.1 fee) can leave
    await dao.connect(cand).transfer(lender.address, units("0.9"));
    await expectError(dao.connect(cand).transfer(lender.address, 1), "TokensLocked");
  });

  it("the fee cannot be paid out of the holding, and a failed application locks nothing", async function () {
    const ctx = await deployDaoFixture();
    const [cand] = await candidates(ctx, 1, "25");
    await expectError(apply(ctx, cand), "FeeNeedsUnlockedTokens");
    expect(await lockOf(ctx, cand)).to.equal("0");
    await ctx.dao.transfer(cand.address, units("0.1"));
    await apply(ctx, cand);
    await expectLocked(ctx, cand);
  });

  it("the holding is rounded up at the application price", async function () {
    const ctx = await deployDaoFixture({ settings: { feedPrice: 3n * 10n ** 8n } });
    const [cand] = await candidates(ctx, 1, "9000");
    await ctx.dao.connect(cand).approve(ctx.dao.address, units("34")); // the $100 fee is 33.3 INV
    await ctx.gov.connect(cand).applyForCeo();
    expect(await lockOf(ctx, cand)).to.equal(units("25000").div(3).add(1).toString());
  });

  it("is freed when the Endorser stage expires", async function () {
    const ctx = await deployDaoFixture();
    const [c] = await candidates(ctx, 1);
    await apply(ctx, c);
    await expectLocked(ctx, c);
    await increaseTime(72 * HOUR);
    await ctx.gov.expireCeoApplication(1);
    await expectFree(ctx, c);
  });

  it("is freed when the candidate is defeated", async function () {
    const ctx = await deployDaoFixture();
    const [c] = await candidates(ctx, 1);
    await apply(ctx, c);
    await endorseCeo(ctx, 1);
    await expectLocked(ctx, c);
    await finish(ctx, 1, false);
    await expectFree(ctx, c);
  });

  it("is freed when a pending application is closed as stale, by either route", async function () {
    const ctx = await deployDaoFixture();
    const [winner, b, c] = await candidates(ctx, 3);
    await apply(ctx, winner);
    await apply(ctx, b);
    await apply(ctx, c);
    await endorseCeo(ctx, 1);
    await finish(ctx, 1, true);
    await expectLocked(ctx, b);
    await ctx.gov.expireCeoApplication(2);
    await expectFree(ctx, b);
    await ctx.gov.connect(ctx.signers[1]).voteOnCeoByEndorser(3);
    await expectFree(ctx, c);
  });

  it("stays locked while elected and is freed when the candidate takes office", async function () {
    const ctx = await deployDaoFixture();
    const [c] = await candidates(ctx, 1);
    await elect(ctx, c);
    await expectLocked(ctx, c);
    await increaseTime(DELAY);
    await ctx.gov.activateElectedCeo();
    expect(await ctx.gov.currentCeo()).to.equal(c.address);
    await expectFree(ctx, c);
  });

  it("is freed when the election is voided at activation", async function () {
    const ctx = await deployDaoFixture();
    const [c] = await makeVoters(ctx, 1, "100", "hold-short"); // verified once, with the short expiry
    const until = (await now()) + 540 * HOUR;
    await ctx.verify(c.address, 7, until);
    await elect(ctx, c);
    await timeTo(until);
    await ctx.gov.activateElectedCeo();
    expect(await ctx.gov.currentCeo()).to.equal(ctx.deployer.address);
    await expectFree(ctx, c);
  });

  it("is freed when the Endorsers void the elected successor", async function () {
    const ctx = await deployDaoFixture();
    const [c] = await candidates(ctx, 1);
    await elect(ctx, c);
    for (const e of ctx.signers.concat(ctx.extraEndorsers).slice(0, 14)) {
      await ctx.gov.connect(e).voteToVoidElectedCeo();
    }
    expect(await ctx.gov.electedCeo()).to.equal(ethers.constants.AddressZero);
    await expectFree(ctx, c);
  });

  it("an Endorser who is also a candidate is locked by the larger amount", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const [e, f] = [signers[1], signers[2]];
    for (const w of [e, f]) await dao.transfer(w.address, units("19")); // 30 INV each
    for (const w of [e, f]) await ctx.verify(w.address);
    await apply(ctx, e);
    await apply(ctx, f);
    expect(await lockOf(ctx, e)).to.equal(HOLDING.toString()); // 25, not 10 + 25
    await expectError(sendAll(ctx, e), "TokensLocked");

    // leaving the seat keeps the candidate holding
    await gov.connect(f).renounceEndorserShip();
    expect(await lockOf(ctx, f)).to.equal(HOLDING.toString());

    // ending the candidacy falls back to the seat bar
    await increaseTime(72 * HOUR);
    await gov.expireCeoApplication(1);
    expect(await lockOf(ctx, e)).to.equal(BAR.toString());
  });
});
