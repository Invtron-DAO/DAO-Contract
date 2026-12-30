const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, increaseTime, makeCommitment, now, expectError, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const H = 3600;

async function apply(ctx, cand, exp) {
  const { dao, gov, whitelist, deployer } = ctx;
  await whitelist.connect(deployer).recordVerification(cand.address, 7, exp ?? (await now()) + 365 * 24 * H, makeCommitment(cand.address));
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
  await gov.connect(cand).applyForCeo();
  return (await gov.nextCeoApplicationId()).toNumber() - 1;
}

async function vote(ctx, id) {
  const { dao, gov, signers, deployer } = ctx;
  await endorseCeo(ctx, id);
  await gov.connect(deployer).voteOnCeoByUser(id, true, deployer.address);
}

describe("O-1: candidate identity is protected until the election ends", function () {
  it("revoking the elected successor during the handover does not void it", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers, deployer } = ctx;
    const a = signers[1];
    const id = await apply(ctx, a);
    await vote(ctx, id);
    await increaseTime(72 * H + 1);
    await gov.finalizeCeoVote(id);
    await whitelist.connect(deployer).revokeVerification(a.address);
    await increaseTime(360 * H + 1);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(a.address);
  });

  it("revoking or overwriting the record during the vote does not void the election", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers, deployer } = ctx;
    const a = signers[1];
    const id = await apply(ctx, a);
    await whitelist.connect(deployer).revokeVerification(a.address);
    await vote(ctx, id);
    await increaseTime(72 * H + 1); // the revocation has taken effect (RV09 M4), so the record can be replaced
    await whitelist.connect(deployer).recordVerification(a.address, 1, (await now()) + 10, makeCommitment(a.address));
    await gov.finalizeCeoVote(id);
    expect(await gov.electedCeo()).to.equal(a.address);
    await increaseTime(360 * H + 1);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(a.address);
  });

  it("removing the recording verifier does not void it", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers, deployer } = ctx;
    const a = signers[1];
    const ver = signers[5];
    await whitelist.connect(deployer).setVerifier(ver.address, true);
    await whitelist.connect(deployer).revokeVerification(a.address);
    await whitelist.connect(ver).recordVerification(a.address, 7, (await now()) + 365 * 24 * H, makeCommitment(a.address));
    await dao.transfer(a.address, E18.mul(100));
    await dao.connect(a).approve(dao.address, E18);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
    await gov.connect(a).applyForCeo();
    const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
    await vote(ctx, id);
    await whitelist.connect(deployer).setVerifier(ver.address, false);
    // RV09 M4: the E-CEO's dismissal ends the other roles only
    expect(await whitelist.isVerified(a.address, 3)).to.equal(false);
    expect(await whitelist.isVerified(a.address, 4)).to.equal(true);
    await increaseTime(72 * H + 1);
    await gov.finalizeCeoVote(id);
    await increaseTime(360 * H + 1);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(a.address);
  });

  it("a record that expires before activation still voids the election", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const a = signers[1];
    const id = await apply(ctx, a, (await now()) + 534 * H);
    await vote(ctx, id);
    await increaseTime(72 * H + 1);
    await gov.finalizeCeoVote(id);
    await increaseTime(500 * H);
    const rc = await (await gov.activateElectedCeo()).wait();
    expect(rc.events.map((e) => e.event)).to.include("ElectedCeoVoided");
    expect(await gov.currentCeo()).to.not.equal(a.address);
  });

  it("applying with a record that ends too soon reverts", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers, deployer } = ctx;
    const a = signers[1];
    await whitelist.connect(deployer).recordVerification(a.address, 7, (await now()) + 400 * H, makeCommitment(a.address));
    await dao.transfer(a.address, E18.mul(100));
    await dao.connect(a).approve(dao.address, E18);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
    await expectError(gov.connect(a).applyForCeo(), "CeoRecordEndsTooSoon");
  });

  it("revoking a non-candidate still works", async function () {
    const ctx = await deployDaoFixture();
    const { whitelist, signers, deployer } = ctx;
    const b = signers[3];
    await whitelist.connect(deployer).revokeVerification(b.address);
    expect(await whitelist.isVerified(b.address, 4)).to.equal(false);
  });
});
