const { ethers } = require("hardhat");
const { expect } = require("chai");
const fx = require("./fixtures");

const HOUR = 3600;
const usd = (n) => n * 1e6;
const PRICE = 1000n * 10n ** 8n;
// One flat rate, so equal holdings give equal ballots whatever their age.
const FLAT = { baseRateBps: 50, maxRateBps: 50 };

/// A request open for holder voting, and a way to move to a given second of that vote with a fresh price.
async function openRequest(overrides = {}) {
  const ctx = await fx.deployDaoFixture({ settings: FLAT });
  const open = async () => {
    const id = await fx.openFundingRequest(ctx, overrides);
    const start = (await fx.deadlineOf(ctx.fundingMgr, id)) - 72 * HOUR;
    /// The next block (the next transaction) is `seconds` into the holder vote.
    const at = async (seconds) => {
      if ((await fx.now()) < start + seconds - 10) {
        await fx.timeTo(start + seconds - 10);
        await ctx.mockFeed.setLatestData(PRICE, start + seconds - 10); // the feed stays fresh
      }
      await ethers.provider.send("evm_setNextBlockTimestamp", [start + seconds]);
    };
    return { id, at, start };
  };
  return { ctx, open };
}

async function close(ctx, id) {
  await fx.toAfterVoting(ctx.fundingMgr, id);
  await ctx.fundingMgr.releaseFundingRequest(id);
  await ctx.fundingMgr.mintTokensForFundingRequest(id);
}

/// Claim and return what was minted to `wallet`, checking it equals what the view showed.
async function claim({ dao, fundingMgr }, id, wallet) {
  const shown = await fundingMgr.getVotingReward(id, wallet.address);
  const before = await dao.balanceOf(wallet.address);
  await fundingMgr.connect(wallet).claimReward(id);
  const got = (await dao.balanceOf(wallet.address)).sub(before);
  expect(got.toString()).to.equal(shown.toString());
  return got;
}

async function proxy({ dao }, holder, delegate) {
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = await dao.nonces(holder.address);
  const deadline = (await fx.now()) + HOUR;
  const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
  const types = { DelegateVP: [
    { name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ] };
  const sig = await holder._signTypedData(domain, types, { delegatee: delegate.address, nonce, deadline });
  const { v, r, s } = ethers.utils.splitSignature(sig);
  await dao.delegateVPbySig(delegate.address, nonce, deadline, v, r, s);
}

/// Reward of a ballot worth `usd6` at $1,000 per INV and a 22% PoDD share.
const fullReward = (usd6) => ethers.BigNumber.from(usd6).mul(22).mul(10n ** 28n).div(1000n * 10n ** 18n);

describe("RV09 EARLY: early votes earn more", function () {
  this.timeout(120000);

  it("three equal ballots at hour 1, 30 and 60 earn 100%, 75% and 50% of the same base", async function () {
    // ten legs, each capped at $10, reach the $100 soft cap; the raise stays under the hard cap, so no pro rata
    const { ctx, open } = await openRequest({ softCapAmount: usd(100) });
    const voters = await fx.makeVoters(ctx, 10, "1000");
    const { id, at } = await open();
    const [first, second, third, ...others] = voters;
    const vote = (w) => fx.castVote(ctx.fundingMgr, w, id, w.address, true);
    await at(1 * HOUR);
    await vote(first);
    for (const w of others) await vote(w);
    await at(30 * HOUR);
    await vote(second);
    await at(60 * HOUR);
    await vote(third);
    await close(ctx, id);
    const base = fullReward(usd(10));
    expect((await claim(ctx, id, first)).toString()).to.equal(base.toString());
    expect((await claim(ctx, id, second)).toString()).to.equal(base.mul(75).div(100).toString());
    expect((await claim(ctx, id, third)).toString()).to.equal(base.mul(50).div(100).toString());
  });

  it("a delegated ballot: the holder's part and both delegate parts carry the share", async function () {
    const { ctx, open } = await openRequest({ softCapAmount: usd(100) });
    const { dao, fundingMgr } = ctx;
    const fillers = await fx.makeVoters(ctx, 8, "1000");
    const [holder, delegate] = await fx.makeVoters(ctx, 2, "1000", "pair");
    const { id, at } = await open();
    for (const w of fillers) await fx.castVote(fundingMgr, w, id, w.address, true);
    await at(30 * HOUR);
    await proxy(ctx, holder, delegate);
    await fx.castVote(fundingMgr, delegate, id, holder.address, true);
    await close(ctx, id);

    const base = fullReward(usd(10)).mul(75).div(100);
    const tenth = base.sub(base.mul(90).div(100));
    expect((await fundingMgr.rewardShareAtVote(id, holder.address)).toNumber()).to.equal(75);
    expect((await fundingMgr.getDelegateReward(id, delegate.address)).toString()).to.equal(base.toString());

    const before = await dao.balanceOf(delegate.address);
    expect((await claim(ctx, id, holder)).toString()).to.equal(base.mul(90).div(100).toString());
    expect((await dao.balanceOf(delegate.address)).sub(before).toString()).to.equal(tenth.toString());
    await fundingMgr.connect(delegate).claimDelegateReward(id);
    expect((await dao.balanceOf(delegate.address)).sub(before).toString()).to.equal(tenth.add(base).toString());
  });

  it("the per-request cap still holds: the share applies after the pro-rata cut", async function () {
    const { ctx, open } = await openRequest({ softCapAmount: usd(100), hardCapAmount: usd(100) });
    const voters = await fx.makeVoters(ctx, 30, "1000");
    const { id, at } = await open();
    for (const [i, hour] of [1, 30, 60].entries()) {
      await at(hour * HOUR);
      for (const w of voters.slice(i * 10, (i + 1) * 10)) await fx.castVote(ctx.fundingMgr, w, id, w.address, true);
    }
    await close(ctx, id);
    // $300 voted in favour against a $100 raise: every leg is cut to a third, then scaled by its share
    const prorata = fullReward(usd(10)).mul(usd(100)).div(usd(300));
    let total = ethers.constants.Zero;
    for (const [i, share] of [100, 75, 50].entries()) {
      for (const w of voters.slice(i * 10, (i + 1) * 10)) {
        const got = await claim(ctx, id, w);
        expect(got.toString()).to.equal(prorata.mul(share).div(100).toString());
        total = total.add(got);
      }
    }
    expect(total.lt(fullReward(usd(100)))).to.equal(true);
  });

  it("a ballot in an anti-sniping extension earns 50%", async function () {
    const { ctx, open } = await openRequest({ softCapAmount: usd(100) });
    const voters = await fx.makeVoters(ctx, 12, "1000");
    const { id, at, start } = await open();
    const vote = (w, inFavor) => fx.castVote(ctx.fundingMgr, w, id, w.address, inFavor);
    for (const w of voters.slice(0, 10)) await vote(w, true);
    await at(71.5 * HOUR);
    await vote(voters[10], false); // flips the result: one more hour
    expect(await fx.deadlineOf(ctx.fundingMgr, id)).to.equal(start + 73 * HOUR);
    await at(72.5 * HOUR);
    await vote(voters[11], true);
    expect((await ctx.fundingMgr.rewardShareAtVote(id, voters[11].address)).toNumber()).to.equal(50);
  });

  it("boundaries: the share steps down exactly at hour 24 and hour 48", async function () {
    const { ctx, open } = await openRequest();
    const voters = await fx.makeVoters(ctx, 4, "1000");
    const { id, at } = await open();
    const times = [24 * HOUR - 1, 24 * HOUR, 48 * HOUR - 1, 48 * HOUR];
    for (const [i, t] of times.entries()) {
      await at(t);
      await fx.castVote(ctx.fundingMgr, voters[i], id, voters[i].address, true);
    }
    const shares = [];
    for (const w of voters) shares.push((await ctx.fundingMgr.rewardShareAtVote(id, w.address)).toNumber());
    expect(shares).to.deep.equal([100, 75, 75, 50]);
  });
});
