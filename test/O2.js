const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, sellBelowBar, fundingDetails, expectError, ROLE_ENDORSER, ROLE_FOUNDER, makeCommitment, now } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function ceoApp(ctx, a) {
  const { dao, gov, verify } = ctx;
  await verify(a.address);
  await dao.transfer(a.address, E18.mul(100));
  await dao.connect(a).approve(dao.address, E18);
  await gov.connect(a).applyForCeo();
  return (await gov.nextCeoApplicationId()).toNumber() - 1;
}

async function fundingReq(ctx) {
  await ctx.dao.approve(ctx.dao.address, E18.mul(10));
  await ctx.fundingMgr.createFundingRequest(fundingDetails());
  return (await ctx.fundingMgr.nextFundingRequestId()).toNumber() - 1;
}

describe("O-2: Endorser identity is checked only when a seat is taken", function () {
  it("a revoked Endorser still votes on a CEO application and a funding request", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, signers } = ctx;
    const id = await ceoApp(ctx, signers[1]);
    const fid = await fundingReq(ctx);
    await whitelist.revokeVerification(signers[10].address);
    expect(await whitelist.isVerified(signers[10].address, ROLE_ENDORSER)).to.equal(false);
    await gov.connect(signers[10]).voteOnCeoByEndorser(id);
    await fundingMgr.connect(signers[10]).voteOnFundingByEndorser(fid);
  });

  it("an Endorser whose verifier was removed still votes", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, signers, deployer } = ctx;
    const ver = signers[5];
    const e = signers[11];
    await whitelist.setVerifier(ver.address, true);
    await whitelist.revokeVerification(e.address);
    await whitelist.connect(ver).recordVerification(e.address, ROLE_ENDORSER, (await now()) + 365 * 86400, makeCommitment(e.address));
    const id = await ceoApp(ctx, signers[1]);
    const fid = await fundingReq(ctx);
    await whitelist.setVerifier(ver.address, false);
    expect(await whitelist.isVerified(e.address, ROLE_ENDORSER)).to.equal(false);
    await gov.connect(e).voteOnCeoByEndorser(id);
    await fundingMgr.connect(e).voteOnFundingByEndorser(fid);
  });

  it("a candidate without a record cannot take a seat", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, deployer, verify } = ctx;
    const c = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: c.address, value: ethers.utils.parseEther("1") });
    await dao.transfer(c.address, E18.mul(100));
    await dao.connect(c).approve(dao.address, E18.mul(10));
    await verify(c.address, ROLE_ENDORSER);
    await gov.connect(c).registerEndorserCandidate();
    await dao.voteForEndorser(c.address);
    await ctx.whitelist.revokeVerification(c.address);
    await expectError(gov.challengeEndorser(c.address), "EndorserNotEligible");
  });

  it("an Endorser below the holding still cannot vote", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers, deployer } = ctx;
    const id = await ceoApp(ctx, signers[1]);
    const fid = await fundingReq(ctx);
    await sellBelowBar(dao, gov, signers[10], deployer, E18.mul(2));
    expect(await gov.isEligibleEndorser(signers[10].address)).to.equal(false);
    await expectError(gov.connect(signers[10]).voteOnCeoByEndorser(id), "EndorserNotEligible");
    await expectError(fundingMgr.connect(signers[10]).voteOnFundingByEndorser(fid), "EndorserNotEligible");
  });
});
