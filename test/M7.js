const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, sellBelowBar, openFundingRequest, fundingDetails, expectError, ROLE_ALL, ROLE_ENDORSER, ROLE_FOUNDER, now } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function ceoApplication(ctx, applicant) {
  const { dao, gov, verify } = ctx;
  await verify(applicant.address);
  await dao.transfer(applicant.address, E18.mul(100));
  await dao.connect(applicant).approve(dao.address, E18);
  await gov.connect(applicant).applyForCeo();
  return (await gov.nextCeoApplicationId()).toNumber() - 1;
}

describe("M-7: Endorser re-checks", function () {
  it("initial Endorsers are eligible in the fixture", async function () {
    const { dao, gov, signers } = await deployDaoFixture();
    expect(await gov.isEligibleEndorser(signers[3].address)).to.equal(true);
    expect(await gov.isEligibleEndorser(ethers.Wallet.createRandom().address)).to.equal(false);
  });

  it("an Endorser whose verification was revoked still votes on a CEO application (O-2)", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers } = ctx;
    const id = await ceoApplication(ctx, signers[1]);
    await whitelist.revokeVerification(signers[10].address);
    expect(await gov.isEligibleEndorser(signers[10].address)).to.equal(true);
    await gov.connect(signers[10]).voteOnCeoByEndorser(id);
    await gov.connect(signers[11]).voteOnCeoByEndorser(id);
  });

  it("an Endorser who sold below $10,000 cannot vote on a CEO application or a funding request", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers, deployer } = ctx;
    const id = await ceoApplication(ctx, signers[1]);
    await sellBelowBar(dao, gov, signers[10], deployer, E18.mul(2)); // 9 INV = $9,000
    await expectError(gov.connect(signers[10]).voteOnCeoByEndorser(id), "EndorserNotEligible");

    await dao.approve(dao.address, E18.mul(10));
    await fundingMgr.createFundingRequest(fundingDetails());
    const fid = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
    await expectError(fundingMgr.connect(signers[10]).voteOnFundingByEndorser(fid), "EndorserNotEligible");
    await fundingMgr.connect(signers[11]).voteOnFundingByEndorser(fid);
  });

  it("an account without a seat cannot vote even if verified for the Endorser role", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 12 });
    const { dao, gov, signers, verify } = ctx;
    const id = await ceoApplication(ctx, signers[1]);
    await verify(signers[19].address, ROLE_ENDORSER);
    await expectError(gov.connect(signers[19]).voteOnCeoByEndorser(id), "OnlyEndorser");
  });

  it("a candidate must be verified and hold $10,000 when taking a seat", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, deployer, verify } = ctx;
    const c = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: c.address, value: ethers.utils.parseEther("1") });
    await dao.transfer(c.address, E18.mul(100));
    await dao.connect(c).approve(dao.address, E18.mul(10));
    await verify(c.address, ROLE_ENDORSER);
    await gov.connect(c).registerEndorserCandidate();
    await dao.voteForEndorser(c.address);
    await whitelist.revokeVerification(c.address);
    await expectError(gov.challengeEndorser(c.address), "EndorserNotEligible");
    await verify(c.address, ROLE_ENDORSER);
    await dao.connect(c).transfer(deployer.address, E18.mul(95)); // 5 INV left after the fee
    await expectError(gov.challengeEndorser(c.address), "EndorserNotEligible");
    await dao.transfer(c.address, E18.mul(50));
    await gov.challengeEndorser(c.address);
    expect(await gov.isEligibleEndorser(c.address)).to.equal(true);
  });

  it("an Endorser cannot endorse their own CEO application", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const id = await ceoApplication(ctx, signers[10]);
    await expectError(gov.connect(signers[10]).voteOnCeoByEndorser(id), "SelfVoting");
  });

  it("an Endorser cannot endorse their own funding request", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    await dao.approve(dao.address, E18.mul(10));
    await ctx.verify(signers[10].address, ROLE_ALL);
    await dao.connect(signers[10]).approve(dao.address, E18.mul(10));
    await fundingMgr.connect(signers[10]).createFundingRequest(fundingDetails());
    const id = (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
    await expectError(fundingMgr.connect(signers[10]).voteOnFundingByEndorser(id), "SelfVoting");
  });

  it("the funding helper still opens a request with other Endorsers", async function () {
    const ctx = await deployDaoFixture();
    const id = await openFundingRequest(ctx, {}, ctx.signers[10]);
    expect((await ctx.fundingMgr.fundingRequests(id)).status).to.equal(1);
  });

  it("renouncing clears registration: returning means registering and paying again", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const e = signers[10];
    expect((await gov.endorserCandidates(e.address)).registered).to.equal(true);
    await gov.connect(e).renounceEndorserShip();
    expect((await gov.endorserCandidates(e.address)).registered).to.equal(false);
    await expectError(gov.challengeEndorser(e.address), "CandidateNotRegistered");
    await dao.connect(e).approve(dao.address, E18.mul(10));
    await gov.connect(e).registerEndorserCandidate(); // pays the fee again
    expect((await gov.endorserCandidates(e.address)).registered).to.equal(true);
  });

  it("an Endorser below $10,000 cannot cancel a pending price feed", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, mockFeed, signers, deployer } = ctx;
    const MockV3Aggregator = await ethers.getContractFactory("MockV3Aggregator");
    const feed2 = await MockV3Aggregator.deploy(8, 1000n * 10n ** 8n);
    await dao.proposePriceFeed(feed2.address);
    await sellBelowBar(dao, gov, signers[10], deployer, E18.mul(2)); // 9 INV = $9,000
    await expectError(gov.connect(signers[10]).cancelPriceFeed(), "OnlyEndorser");
    await gov.connect(signers[11]).cancelPriceFeed();
  });
});
