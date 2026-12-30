const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, openFundingRequest, makeVoters, castVote, expectError } = require("./fixtures");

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


describe("M-6: Sybil and self-voting on funding requests", function () {
  it("the setting is stored", async function () {
    const ctx = await deployDaoFixture({ settings: { minCountedHoldingUsd: 12345 } });
    expect((await ctx.fundingMgr.MIN_COUNTED_HOLDING_USD()).toString()).to.equal("12345");
  });

  it("dust wallets do not reach minForVoters when a minimum is set", async function () {
    const ctx = await deployDaoFixture({ settings: { minForVoters: 5, minCountedHoldingUsd: 1000000 } });
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const dust = await makeVoters(ctx, 6, "0.00001", "dust");
    for (const w of dust) await castVote(fundingMgr, w, id, w.address, true);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(0);
    expect((await fundingMgr.fundingRequests(id)).userVotesFor.gt(0)).to.equal(true);
    const real = await makeVoters(ctx, 6, "10", "real");
    for (const w of real) await castVote(fundingMgr, w, id, w.address, true);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(6);
  });

  it("with the minimum at 1 every voter with power still counts", async function () {
    const ctx = await deployDaoFixture();
    const id = await openFundingRequest(ctx);
    const dust = await makeVoters(ctx, 2, "0.00001", "dust");
    for (const w of dust) await castVote(ctx.fundingMgr, w, id, w.address, true);
    expect((await ctx.fundingMgr.forVoterCount(id)).toNumber()).to.equal(2);
  });

  it("a delegate with a dust balance is not counted; the holder is", async function () {
    const ctx = await deployDaoFixture({ settings: { minCountedHoldingUsd: 1000000 } });
    const { fundingMgr } = ctx;
    const id = await openFundingRequest(ctx);
    const [holder] = await makeVoters(ctx, 1, "10", "holder");
    const [caster] = await makeVoters(ctx, 1, "0.00001", "caster");
    await delegateVotingTo(ctx, holder, caster);
    await castVote(fundingMgr, caster, id, holder.address, true);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(1);
  });

  it("a zero-power caster is not counted", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr, dao } = ctx;
    const id = await openFundingRequest(ctx);
    const [holder] = await makeVoters(ctx, 1, "10", "holder");
    const caster = ethers.Wallet.createRandom().connect(ethers.provider);
    await ethers.provider.send("hardhat_setBalance", [caster.address, "0x56BC75E2D63100000"]);
    expect((await dao.balanceOf(caster.address)).toString()).to.equal("0");
    await delegateVotingTo(ctx, holder, caster);
    await castVote(fundingMgr, caster, id, holder.address, true);
    expect((await fundingMgr.forVoterCount(id)).toNumber()).to.equal(1);
  });

  it("the proposer cannot vote on their own request, directly or as a proxy", async function () {
    const ctx = await deployDaoFixture();
    const { fundingMgr, deployer } = ctx;
    const [holder] = await makeVoters(ctx, 1, "10", "holder");
    const id = await openFundingRequest(ctx, {}, deployer);
    await expectError(castVote(fundingMgr, deployer, id, deployer.address, true), "SelfVoting");
    await delegateVotingTo(ctx, holder, deployer).catch(() => {});
    await expectError(castVote(fundingMgr, deployer, id, holder.address, true), "SelfVoting");
  });
});
