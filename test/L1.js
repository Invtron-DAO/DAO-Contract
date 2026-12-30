const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, toAfterVoting, expectError, endorseCeo } = require("./fixtures");

const USD = (n) => n * 1e6;
const podd = (usd6) =>
  ethers.BigNumber.from(usd6).mul(22).mul(ethers.BigNumber.from(10).pow(28)).div(ethers.utils.parseUnits("1000", 18));

async function delegateVotingTo(ctx, holder, delegate) {
  const { dao, gov } = ctx;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const nonce = await dao.nonces(holder.address);
  const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
  const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
  const types = { DelegateVP: [
    { name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ] };
  const sig = await holder._signTypedData(domain, types, { delegatee: delegate.address, nonce, deadline });
  const { v, r, s } = ethers.utils.splitSignature(sig);
  await dao.delegateVPbySig(delegate.address, nonce, deadline, v, r, s);
}

async function openCeoApplication(ctx, candidate) {
  const { dao, gov, verify, signers, extraEndorsers } = ctx;
  await verify(candidate.address);
  await dao.transfer(candidate.address, ethers.utils.parseUnits("100", 18));
  await dao.connect(candidate).approve(dao.address, ethers.utils.parseUnits("1", 18));
  await gov.connect(candidate).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  const endorsers = signers.concat(extraEndorsers);
  await endorseCeo(ctx, id);
  return id;
}

describe("L-1: proxy ballot fixes", function () {
  it("the delegate claims the reward for its own power without the holder claiming", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr } = ctx;
    const id = await openFundingRequest(ctx, { softCapAmount: USD(50) });
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);
    // the in-favour side reaches the $50 soft cap, so the "against" side is paid once it sinks the request
    for (const v of await makeVoters(ctx, 10, "10", "pro")) await castVote(fundingMgr, v, id, v.address, true);
    await castVote(fundingMgr, delegate, id, holder.address, false);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);

    const own = podd(USD(5));
    expect((await fundingMgr.getDelegateReward(id, delegate.address)).toString()).to.equal(own.toString());
    const before = await dao.balanceOf(delegate.address);
    await fundingMgr.connect(delegate).claimDelegateReward(id);
    expect((await dao.balanceOf(delegate.address)).sub(before).toString()).to.equal(own.toString());
    await expectError(fundingMgr.connect(delegate).claimDelegateReward(id), "RewardAlreadyClaimed");
    expect((await fundingMgr.getDelegateReward(id, delegate.address)).toString()).to.equal("0");

    // The holder's later claim pays the holder 90% and the delegate 10% of the holder's part only: no double pay
    const holderShare = podd(USD(5)).mul(90).div(100);
    const mid = await dao.balanceOf(delegate.address);
    await fundingMgr.connect(holder).claimReward(id);
    expect((await dao.balanceOf(delegate.address)).sub(mid).toString()).to.equal(podd(USD(5)).sub(holderShare).toString());
    expect((await fundingMgr.getVotingReward(id, holder.address)).toString()).to.equal(holderShare.toString());
  });

  it("no own-power reward for a wrong ballot, a stranger, or a delegate with no own power used", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [delegate, holder, stranger] = await makeVoters(ctx, 3);
    await delegateVotingTo(ctx, holder, delegate);
    await castVote(fundingMgr, delegate, id, holder.address, true); // will be defeated
    await expectError(fundingMgr.connect(delegate).claimDelegateReward(id), "ProposalNotFinalized");
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.finalizeFundingRequest(id);
    await expectError(fundingMgr.connect(delegate).claimDelegateReward(id), "VoteMismatch");
    await expectError(fundingMgr.connect(stranger).claimDelegateReward(id), "AddressDidNotVote");
  });

  it("a holder revokes their proxy while locked; later ballots by the old delegate fail", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr } = ctx;
    const id1 = await openFundingRequest(ctx);
    const id2 = await openFundingRequest(ctx);
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);
    await castVote(fundingMgr, holder, id1, holder.address, true); // locks the holder
    await expectError(delegateVotingTo(ctx, holder, holder), "TokensLocked"); // re-delegation stays blocked
    const rc = await (await dao.connect(holder).revokeVotingDelegate()).wait();
    const ev = rc.events.find((e) => e.event === "VotingDelegateRevoked");
    expect(ev.args.holder).to.equal(holder.address);
    expect(ev.args.previousDelegate).to.equal(delegate.address);
    expect(await dao.votingDelegate(holder.address)).to.equal(ethers.constants.AddressZero);
    await expectError(castVote(fundingMgr, delegate, id2, holder.address, true), "NotAuthorizedDelegate");
    // the holder's earlier ballot is untouched
    expect(await fundingMgr.hasBallot(id1, holder.address)).to.equal(true);
  });

  it("casting a holder's CEO ballot does not use up the delegate's own CEO ballot", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const cid = await openCeoApplication(ctx, signers[1]);
    const [delegate, holder] = await makeVoters(ctx, 2);
    await delegateVotingTo(ctx, holder, delegate);
    await gov.connect(delegate).voteOnCeoByUser(cid, true, holder.address);
    expect(await gov.ceoUsersVoted(cid, holder.address)).to.equal(true);
    expect(await gov.ceoUsersVoted(cid, delegate.address)).to.equal(false);
    await gov.connect(delegate).voteOnCeoByUser(cid, true, delegate.address);
    expect(await gov.ceoUsersVoted(cid, delegate.address)).to.equal(true);
  });
});
