const { ethers } = require("hardhat");
const { expect } = require("chai");
const fx = require("./fixtures");

const usd = (n) => n * 1e6;
const HUGE = 1e15; // soft cap that no vote can reach

async function vote(ctx, wallets, id, inFavor) {
  for (const w of wallets) await fx.castVote(ctx.fundingMgr, w, id, w.address, inFavor);
}

async function finalize(ctx, id) {
  await fx.toAfterVoting(ctx.fundingMgr, id);
  await ctx.fundingMgr.finalizeFundingRequest(id);
}

/// The view shows nothing and the claim is refused.
async function expectNoReward({ fundingMgr }, id, wallet) {
  expect((await fundingMgr.getVotingReward(id, wallet.address)).toString()).to.equal("0");
  await fx.expectError(fundingMgr.connect(wallet).claimReward(id), "VoteMismatch");
}

/// The claim mints exactly what the view showed, which is not zero.
async function expectPaid({ dao, fundingMgr }, id, wallet) {
  const shown = await fundingMgr.getVotingReward(id, wallet.address);
  expect(shown.gt(0)).to.equal(true);
  const before = await dao.balanceOf(wallet.address);
  await fundingMgr.connect(wallet).claimReward(id);
  expect((await dao.balanceOf(wallet.address)).sub(before).toString()).to.equal(shown.toString());
}

/// `delegate` casts `holder`'s ballot under a signed proxy, so its own power is in it too.
async function castByDelegate(ctx, id, holder, delegate, inFavor) {
  const { dao } = ctx;
  if ((await dao.getDelegate(holder.address)) === delegate.address) { // one proxy serves every request
    await fx.castVote(ctx.fundingMgr, delegate, id, holder.address, inFavor);
    return;
  }
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = await dao.nonces(holder.address);
  const deadline = (await fx.now()) + 3600;
  const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
  const types = { DelegateVP: [
    { name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ] };
  const sig = await holder._signTypedData(domain, types, { delegatee: delegate.address, nonce, deadline });
  const { v, r, s } = ethers.utils.splitSignature(sig);
  await dao.delegateVPbySig(delegate.address, nonce, deadline, v, r, s);
  await fx.castVote(ctx.fundingMgr, delegate, id, holder.address, inFavor);
}

async function expectNoDelegateReward({ fundingMgr }, id, delegate) {
  expect((await fundingMgr.getDelegateReward(id, delegate.address)).toString()).to.equal("0");
  await fx.expectError(fundingMgr.connect(delegate).claimDelegateReward(id), "VoteMismatch");
}

async function expectDelegatePaid({ dao, fundingMgr }, id, delegate) {
  const shown = await fundingMgr.getDelegateReward(id, delegate.address);
  expect(shown.gt(0)).to.equal(true);
  const before = await dao.balanceOf(delegate.address);
  await fundingMgr.connect(delegate).claimDelegateReward(id);
  expect((await dao.balanceOf(delegate.address)).sub(before).toString()).to.equal(shown.toString());
}

describe("RV09 M11a: against ballots are paid only on a request that could have passed", function () {
  this.timeout(120000);

  it("farming: an unreachable soft cap with only against votes pays nothing", async function () {
    const ctx = await fx.deployDaoFixture({ minForVoters: 3 });
    const farm = await fx.makeVoters(ctx, 4, "1000", "farm");
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push(await fx.openFundingRequest(ctx, { softCapAmount: HUGE, hardCapAmount: HUGE }));
    const [holder, delegate, ...others] = farm;
    for (const id of ids) {
      await castByDelegate(ctx, id, holder, delegate, false);
      await vote(ctx, others, id, false);
    }
    for (const id of ids) {
      await finalize(ctx, id);
      expect(await ctx.fundingMgr.fundingStatus(id)).to.equal(3);
      expect((await ctx.fundingMgr.totalVoterCount(id)).toNumber()).to.equal(4);
      for (const w of [holder, ...others]) await expectNoReward(ctx, id, w);
      await expectNoDelegateReward(ctx, id, delegate);
    }
  });

  it("near miss: in favour reached the soft cap and against pushed it below, so the against side is paid", async function () {
    const ctx = await fx.deployDaoFixture({ minForVoters: 3 });
    // each leg is capped at 10% of the $100 soft cap, so ten in-favour legs reach it exactly
    const id = await fx.openFundingRequest(ctx, { softCapAmount: usd(100), hardCapAmount: usd(200) });
    const fors = await fx.makeVoters(ctx, 10, "100", "for");
    const [holder, delegate, other] = await fx.makeVoters(ctx, 3, "100", "against");
    await vote(ctx, fors, id, true);
    await castByDelegate(ctx, id, holder, delegate, false);
    await vote(ctx, [other], id, false);
    expect((await ctx.fundingMgr.fundingRequests(id)).userVotesFor.toNumber()).to.equal(usd(100));
    await finalize(ctx, id);
    expect(await ctx.fundingMgr.fundingStatus(id)).to.equal(3);
    await expectPaid(ctx, id, holder);
    await expectPaid(ctx, id, other);
    await expectDelegatePaid(ctx, id, delegate);
    await expectNoReward(ctx, id, fors[0]);
  });

  it("in favour just short of the soft cap: the against side is not paid", async function () {
    const ctx = await fx.deployDaoFixture();
    const id = await fx.openFundingRequest(ctx, { softCapAmount: usd(100), hardCapAmount: usd(200) });
    const fors = await fx.makeVoters(ctx, 9, "100", "for");
    const [against] = await fx.makeVoters(ctx, 1, "100", "against");
    await vote(ctx, fors, id, true);
    await vote(ctx, [against], id, false);
    await finalize(ctx, id);
    await expectNoReward(ctx, id, against);
  });
});

describe("RV09 M11b: a rejected request pays nobody, a lapsed one pays the in-favour side", function () {
  this.timeout(120000);
  const RELEASE_WINDOW = 7 * 24 * 3600;

  /// A passed request: ten holders and one proxy ballot (holder + delegate) in favour, one holder against.
  async function passed() {
    const ctx = await fx.deployDaoFixture();
    const id = await fx.openFundingRequest(ctx, { softCapAmount: usd(100), hardCapAmount: usd(200) });
    const fors = await fx.makeVoters(ctx, 10, "100", "for");
    const [holder, delegate, against] = await fx.makeVoters(ctx, 3, "100", "other");
    await vote(ctx, fors, id, true);
    await castByDelegate(ctx, id, holder, delegate, true);
    await vote(ctx, [against], id, false);
    await fx.toAfterVoting(ctx.fundingMgr, id);
    return { ctx, id, fors, holder, delegate, against };
  }

  it("rejected by the E-CEO: Vetoed, marked rejected, nobody is paid", async function () {
    const { ctx, id, fors, holder, delegate, against } = await passed();
    expect(await ctx.fundingMgr.fundingRejected(id)).to.equal(false);
    await ctx.fundingMgr.rejectFundingRequest(id, ethers.utils.formatBytes32String("no"));
    expect(await ctx.fundingMgr.fundingStatus(id)).to.equal(5);
    expect(await ctx.fundingMgr.fundingRejected(id)).to.equal(true);
    for (const w of [...fors, holder, against]) await expectNoReward(ctx, id, w);
    await expectNoDelegateReward(ctx, id, delegate);
  });

  it("release window lapsed: Vetoed, not rejected, the in-favour side is paid", async function () {
    const { ctx, id, fors, holder, delegate, against } = await passed();
    await fx.increaseTime(RELEASE_WINDOW + 1);
    await ctx.fundingMgr.finalizeFundingRequest(id);
    expect(await ctx.fundingMgr.fundingStatus(id)).to.equal(5);
    expect(await ctx.fundingMgr.fundingRejected(id)).to.equal(false);
    for (const w of [...fors, holder]) await expectPaid(ctx, id, w);
    await expectDelegatePaid(ctx, id, delegate);
    await expectNoReward(ctx, id, against);
  });
});
