const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  deployDaoFixture,
  DEFAULT_SETTINGS,
  fundingConfig,
  openFundingRequest,
  makeVoters,
  castVote,
  toAfterVoting,
  timeTo,
  expectError,
} = require("./fixtures");

const USD = (n) => Math.round(n * 1e6); // USD(6)
const DEFEATED = 3;
const EXECUTED = 4;

// Price is $1,000/INV. A fresh wallet holding 10 INV ($10,000) has a Voting Value of
// 0.05% = $5, capped at 10% of the soft cap.

/// PoDD in INV wei for a recorded power in USD(6): 22% at $1,000/INV.
const podd = (usd6) =>
  ethers.BigNumber.from(usd6).mul(22).mul(ethers.BigNumber.from(10).pow(28)).div(ethers.utils.parseUnits("1000", 18));

/// Sign a DelegateVP so `delegate` may vote with `holder`'s power.
async function delegateVotingTo(ctx, holder, delegate) {
  const { dao } = ctx;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const nonce = await dao.nonces(holder.address);
  const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
  const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
  const types = {
    DelegateVP: [
      { name: "delegatee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const sig = await holder._signTypedData(domain, types, { delegatee: delegate.address, nonce, deadline });
  const { v, r, s } = ethers.utils.splitSignature(sig);
  await dao.delegateVPbySig(delegate.address, nonce, deadline, v, r, s);
}

describe("Funding votes (open ballots)", function () {
  it("a vote is public and counted as soon as it is cast", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(100), hardCapAmount: USD(200) });
    const [v, w] = await makeVoters(ctx, 2);
    expect(await fundingMgr.hasBallot(id, v.address)).to.equal(false);

    const tx = await castVote(fundingMgr, v, id, v.address, true);
    const ev = (await tx.wait()).events.find((e) => e.event === "Voted");
    expect(ev.args.voter).to.equal(v.address);
    expect(ev.args.inFavor).to.equal(true);
    expect(ev.args.votingPower.toNumber()).to.equal(USD(5));

    let req = await fundingMgr.fundingRequests(id);
    expect(req.userVotesFor.toNumber()).to.equal(USD(5));
    expect(req.userVotesAgainst.toNumber()).to.equal(0);
    expect(await fundingMgr.hasBallot(id, v.address)).to.equal(true);
    expect(await fundingMgr.fundingUserVoteChoice(id, v.address)).to.equal(true);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(1);
    expect((await fundingMgr.raisedAmount(id)).toNumber()).to.equal(USD(5));

    await castVote(fundingMgr, w, id, w.address, false);
    req = await fundingMgr.fundingRequests(id);
    expect(req.userVotesAgainst.toNumber()).to.equal(USD(5));
    expect(await fundingMgr.hasBallot(id, w.address)).to.equal(true);
    expect(await fundingMgr.fundingUserVoteChoice(id, w.address)).to.equal(false);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(1); // "against" voters are not counted
    expect((await fundingMgr.raisedAmount(id)).toNumber()).to.equal(0);
  });

  it("votes are rejected twice, or after the deadline", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [v, w, delegate, holder] = await makeVoters(ctx, 4);
    await delegateVotingTo(ctx, holder, delegate);

    // Same holder twice on the same request: one ballot per holder per request
    await castVote(fundingMgr, v, id, v.address, true);
    await expectError(castVote(fundingMgr, v, id, v.address, false), "FundingUserAlreadyVoted");
    // A delegate whose power backed a holder's ballot cannot then cast their own on that request
    await castVote(fundingMgr, delegate, id, holder.address, true);
    await expectError(castVote(fundingMgr, delegate, id, delegate.address, true), "FundingUserAlreadyVoted");

    await toAfterVoting(fundingMgr, id);
    await expectError(castVote(fundingMgr, w, id, w.address, true), "FundingVotingEnded");
  });

  it("a wallet that only cast a holder's ballot has no ballot of its own", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(50), hardCapAmount: USD(200) });
    const [delegate, holder, stranger] = await makeVoters(ctx, 3);
    await delegateVotingTo(ctx, holder, delegate);
    // the in-favour side reaches the $50 soft cap, so the "against" side is paid once it sinks the request
    for (const v of await makeVoters(ctx, 10, "10", "pro")) await castVote(fundingMgr, v, id, v.address, true);

    await castVote(fundingMgr, delegate, id, holder.address, false); // $5 holder + $5 delegate, against
    expect(await fundingMgr.hasBallot(id, holder.address)).to.equal(true);
    expect(await fundingMgr.hasBallot(id, delegate.address)).to.equal(false);
    expect(await fundingMgr.fundingUsersVoted(id, delegate.address)).to.equal(true);

    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);
    expect((await fundingMgr.fundingRequests(id)).status).to.equal(DEFEATED);

    // The delegate's default `false` choice must not read as an "against" ballot of their own
    expect((await fundingMgr.getVotingReward(id, delegate.address)).toString()).to.equal("0");
    await expectError(fundingMgr.connect(delegate).claimReward(id), "AddressDidNotVote");
    await expectError(fundingMgr.connect(stranger).claimReward(id), "AddressDidNotVote");

    // The holder's claim pays 90% of the holder's part to the holder and the other 10% to the delegate;
    // the delegate's own power is claimed separately (L-1)
    const holderShare = podd(USD(5)).mul(90).div(100);
    const delegateShare = podd(USD(5)).sub(holderShare);
    expect((await fundingMgr.getVotingReward(id, holder.address)).toString()).to.equal(holderShare.toString());
    const before = [await dao.balanceOf(holder.address), await dao.balanceOf(delegate.address)];
    await fundingMgr.connect(holder).claimReward(id);
    expect((await dao.balanceOf(holder.address)).sub(before[0]).toString()).to.equal(holderShare.toString());
    expect((await dao.balanceOf(delegate.address)).sub(before[1]).toString()).to.equal(delegateShare.toString());
  });

  it("gives the same result for any vote order", async function () {
    async function run(reverse) {
      const ctx = await deployDaoFixture();
      const { fundingMgr } = ctx;
      // Soft cap $10 -> $1 per voter. 14 for, 2 against: $12 net, above the $11 hard cap.
      const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(11) });
      const voters = await makeVoters(ctx, 16);
      const order = voters.map((v, i) => ({ v, inFavor: i >= 2 })); // "against" first...
      if (reverse) order.reverse(); // ...or last, after the hard cap is already passed
      for (const { v, inFavor } of order) await castVote(fundingMgr, v, id, v.address, inFavor);
      const req = await fundingMgr.fundingRequests(id);
      return {
        forVotes: req.userVotesFor.toString(),
        against: req.userVotesAgainst.toString(),
        raised: (await fundingMgr.raisedAmount(id)).toString(),
        count: (await fundingMgr.forVoterCount(id)).toString(),
      };
    }
    const a = await run(false);
    const b = await run(true);
    expect(a).to.deep.equal(b);
    expect(a.forVotes).to.equal(String(USD(14)));
    expect(a.against).to.equal(String(USD(2)));
    expect(a.raised).to.equal(String(USD(11)));
  });
});

describe("Funding outcome (RV09 §2)", function () {
  it("rejects a zero voter minimum at deployment", async function () {
    const F = await ethers.getContractFactory("FundingManagerContract");
    await expectError(F.deploy(fundingConfig({ ...DEFAULT_SETTINGS, minForVoters: 0 })), "InvalidMinForVoters");
    expect((await (await F.deploy(fundingConfig({ ...DEFAULT_SETTINGS, minForVoters: 200 }))).minForVoters()).toNumber()).to.equal(200);
  });

  it("majority but below the soft cap -> Defeated, and 'against' voters can claim PoDD", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, deployer } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(50), hardCapAmount: USD(200) });
    const voters = await makeVoters(ctx, 11);
    for (let i = 0; i < 11; i++) await castVote(fundingMgr, voters[i], id, voters[i].address, i > 0);

    // 10 for ($50) vs 1 against ($5): majority, raised $45 < $50 soft cap
    await expectError(fundingMgr.finalizeFundingRequest(id), "FundingVotingActive");
    await toAfterVoting(fundingMgr, id);
    await expectError(fundingMgr.connect(deployer).releaseFundingRequest(id), "FundingProposalFailed");
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingProposalFailed");
    await fundingMgr.finalizeFundingRequest(id);
    expect((await fundingMgr.fundingRequests(id)).status).to.equal(DEFEATED);

    // The "against" voter is rewarded: 22% of $5 at $1,000/INV = 0.0011 INV
    const against = voters[0];
    const expected = podd(USD(5));
    expect((await fundingMgr.getVotingReward(id, against.address)).toString()).to.equal(expected.toString());
    const before = await dao.balanceOf(against.address);
    await fundingMgr.connect(against).claimReward(id);
    expect((await dao.balanceOf(against.address)).sub(before).toString()).to.equal(expected.toString());
    await expectError(fundingMgr.connect(against).claimReward(id), "RewardAlreadyClaimed");
    await expectError(fundingMgr.connect(voters[1]).claimReward(id), "VoteMismatch");
  });

  it("below the voter minimum -> Defeated; at the minimum -> passes (minForVoters = 12)", async function () {
    async function run(forVoters) {
      const ctx = await deployDaoFixture({ minForVoters: 12 });
      const { fundingMgr } = ctx;
      // Soft cap $10 -> $1 per voter; any 10+ voters reach it
      const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(100) });
      const voters = await makeVoters(ctx, forVoters);
      for (const v of voters) await castVote(fundingMgr, v, id, v.address, true);
      await toAfterVoting(fundingMgr, id);
      return { ctx, id };
    }

    const below = await run(11);
    expect((await below.ctx.fundingMgr.raisedAmount(below.id)).toNumber()).to.equal(USD(11)); // soft cap met
    await below.ctx.fundingMgr.finalizeFundingRequest(below.id);
    expect((await below.ctx.fundingMgr.fundingRequests(below.id)).status).to.equal(DEFEATED);

    const at = await run(12);
    await expectError(at.ctx.fundingMgr.finalizeFundingRequest(at.id), "FundingProposalPassed");
    await at.ctx.fundingMgr.connect(at.ctx.deployer).releaseFundingRequest(at.id);
    await at.ctx.fundingMgr.mintTokensForFundingRequest(at.id);
    expect((await at.ctx.fundingMgr.fundingRequests(at.id)).status).to.equal(EXECUTED);
  });

  it("at or above the soft cap with enough voters -> mints the raised amount, capped at the hard cap", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, invUsd, deployer } = ctx;
    // Soft cap $10 ($1 per voter), hard cap $11. 14 for, 1 against -> $13 net -> clamped to $11.
    const id = await openFundingRequest(ctx, { softCapAmount: USD(10), hardCapAmount: USD(11) });
    const voters = await makeVoters(ctx, 15);
    for (let i = 0; i < voters.length; i++) await castVote(fundingMgr, voters[i], id, voters[i].address, i > 0);

    // The E-CEO cannot approve, and nobody can mint, while voting is open
    await expectError(fundingMgr.connect(deployer).releaseFundingRequest(id), "FundingVotingActive");
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingVotingActive");
    await toAfterVoting(fundingMgr, id);
    await expectError(fundingMgr.mintTokensForFundingRequest(id), "FundingRequestNotApproved");
    await fundingMgr.connect(deployer).releaseFundingRequest(id);
    await fundingMgr.mintTokensForFundingRequest(id);

    const minted = ethers.BigNumber.from(USD(11)).mul(ethers.BigNumber.from(10).pow(12));
    expect((await invUsd.balanceOf(deployer.address)).toString()).to.equal(minted.toString());
    const ex = await dao.getExchangeState(id);
    expect(ex.remaining.toString()).to.equal(minted.toString());
    expect(ex.limit.toString()).to.equal(minted.div(10).toString());

    // An in-favour voter is rewarded on the full recorded power ($1)
    expect((await fundingMgr.getVotingReward(id, voters[1].address)).gt(0)).to.equal(true);
    await fundingMgr.connect(voters[1]).claimReward(id);
    await expectError(fundingMgr.connect(voters[0]).claimReward(id), "VoteMismatch");
  });

  it("delegated ballots count the holder and the delegate once each", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(100), hardCapAmount: USD(200) });
    const [delegate, h1, h2] = await makeVoters(ctx, 3);
    await delegateVotingTo(ctx, h1, delegate);
    await delegateVotingTo(ctx, h2, delegate);

    // First ballot: delegate's own $5 + holder's $5
    await castVote(fundingMgr, delegate, id, h1.address, true);
    expect((await fundingMgr.fundingRequests(id)).userVotesFor.toNumber()).to.equal(USD(10));
    expect((await fundingMgr.votingPowerAtVote(id, h1.address)).toNumber()).to.equal(USD(5));
    expect((await fundingMgr.delegateePowerAtVote(id, h1.address)).toNumber()).to.equal(USD(5));
    expect(await fundingMgr.delegateAtVote(id, h1.address)).to.equal(delegate.address);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(2); // h1 + delegate

    // Second ballot: the delegate's own power already counted, so only h2's $5
    await castVote(fundingMgr, delegate, id, h2.address, true);
    expect((await fundingMgr.fundingRequests(id)).userVotesFor.toNumber()).to.equal(USD(15));
    expect((await fundingMgr.delegateePowerAtVote(id, h2.address)).toNumber()).to.equal(0);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(3); // + h2, delegate not again
    // ...and the delegate's whole counted balance (10 INV) is locked once, not twice
    expect(ethers.utils.formatUnits(await ctx.dao.lockedBalanceForFundingVote(delegate.address))).to.equal("10.0");
  });

  it("a delegate's own ballot keeps its direction when they also cast a holder's ballot", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);

    await castVote(fundingMgr, delegate, id, delegate.address, true);
    await castVote(fundingMgr, delegate, id, holder.address, false);
    // The delegate's power is in their own ballot, so the holder's ballot carries only the holder's
    const req = await fundingMgr.fundingRequests(id);
    expect(req.userVotesFor.toNumber()).to.equal(USD(5));
    expect(req.userVotesAgainst.toNumber()).to.equal(USD(5));

    expect(await fundingMgr.fundingUserVoteChoice(id, delegate.address)).to.equal(true);
    expect(await fundingMgr.fundingUserVoteChoice(id, holder.address)).to.equal(false);
  });

  it("a wallet whose ballot someone else cast adds no power when it casts for another holder", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [dave, bob, alice] = await makeVoters(ctx, 3);
    await delegateVotingTo(ctx, bob, dave);   // Dave may vote for Bob
    await delegateVotingTo(ctx, alice, bob);  // Bob may vote for Alice

    await castVote(fundingMgr, dave, id, bob.address, true); // uses Dave's and Bob's power
    await castVote(fundingMgr, bob, id, alice.address, true); // Bob's power already counted
    expect((await fundingMgr.votingPowerAtVote(id, alice.address)).toNumber()).to.equal(USD(5));
    expect((await fundingMgr.delegateePowerAtVote(id, alice.address)).toNumber()).to.equal(0);
    expect((await fundingMgr.fundingRequests(id)).userVotesFor.toNumber()).to.equal(USD(15));
  });

  it("a delegate's tokens backing a ballot are locked for 73 hours", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, deployer } = ctx;
    const id = await openFundingRequest(ctx);
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);
    await castVote(fundingMgr, delegate, id, holder.address, true);

    const locked = await dao.lockedBalanceForFundingVote(delegate.address);
    const bal = await dao.balanceOf(delegate.address);
    await expectError(dao.connect(delegate).transfer(deployer.address, bal), "TokensLocked");
    await dao.connect(delegate).transfer(deployer.address, bal.sub(locked)); // the free part moves
    const unlock = (await dao.tokenUnlockTimeForFundingVote(delegate.address)).toNumber();
    await timeTo(unlock);
    await dao.connect(delegate).transfer(deployer.address, locked);
  });

  it("an expired lock is not carried into the next vote", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, mockFeed } = ctx;
    const [v] = await makeVoters(ctx, 1);
    const a = await openFundingRequest(ctx);
    await castVote(fundingMgr, v, a, v.address, true);
    expect(ethers.utils.formatUnits(await dao.lockedBalanceForFundingVote(v.address))).to.equal("10.0");

    await timeTo((await dao.tokenUnlockTimeForFundingVote(v.address)).toNumber() + 3600);
    await mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    const b = await openFundingRequest(ctx);
    await castVote(fundingMgr, v, b, v.address, true);
    expect(ethers.utils.formatUnits(await dao.lockedBalanceForFundingVote(v.address))).to.equal("10.0");
  });

  it("a holder who votes directly gives no reward share to their delegate (D5)", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);

    await castVote(fundingMgr, holder, id, holder.address, true);
    expect(await fundingMgr.delegateAtVote(id, holder.address)).to.equal(ethers.constants.AddressZero);
  });

  it("199 in-favour voters -> Defeated; 200 -> passes (minForVoters = 200)", async function () {
    this.timeout(15 * 60 * 1000);
    const ctx = await deployDaoFixture({ minForVoters: 200 });
    const { dao, fundingMgr, deployer } = ctx;
    const voters = await makeVoters(ctx, 200, "10", "v200");
    // Soft cap $100 -> $10 per voter; each voter has $5, so 20+ voters reach the soft cap.
    const details = { softCapAmount: USD(100), hardCapAmount: USD(500) };

    async function runRequest(n) {
      // Keep the mock feed within its 24-hour staleness limit across the time jumps
      await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
      const id = await openFundingRequest(ctx, details);
      for (const v of voters.slice(0, n)) await castVote(fundingMgr, v, id, v.address, true);
      await toAfterVoting(fundingMgr, id);
      expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(n);
      return id;
    }

    const a = await runRequest(199);
    await fundingMgr.finalizeFundingRequest(a);
    expect((await fundingMgr.fundingRequests(a)).status).to.equal(DEFEATED);

    // The 73-hour vote locks outlast the 72-hour voting window: wait for the last one to expire.
    await timeTo((await dao.tokenUnlockTimeForFundingVote(voters[198].address)).toNumber() + 60);
    const b = await runRequest(200);
    await fundingMgr.connect(deployer).releaseFundingRequest(b);
    await fundingMgr.mintTokensForFundingRequest(b);
    expect((await fundingMgr.fundingRequests(b)).status).to.equal(EXECUTED);
  });
});
