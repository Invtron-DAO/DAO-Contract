const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, expectError, ROLE_ENDORSER } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function newCandidate(ctx, tag) {
  const { dao, gov, deployer, verify, fundingMgr } = ctx;
  const w = new ethers.Wallet(ethers.utils.keccak256(ethers.utils.toUtf8Bytes(tag)), ethers.provider);
  await ethers.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
  await dao.transfer(w.address, E18.mul(100));
  await dao.connect(w).approve(dao.address, E18.mul(10));
  await verify(w.address, ROLE_ENDORSER);
  await gov.connect(w).registerEndorserCandidate();
  return w;
}

describe("H-1: Endorser seats need support", function () {
  it("a zero-support candidate cannot take an empty seat", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov } = ctx;
    const c = await newCandidate(ctx, "h1-zero");
    expect((await gov.activeEndorserList()).length).to.equal(26);
    await expectError(gov.challengeEndorser(c.address), "NotEnoughVotes");
    expect((await gov.endorserCandidates(c.address)).active).to.equal(false);
  });

  it("support below the minimum is refused, enough support takes the seat", async function () {
    const ctx = await deployDaoFixture({ settings: { minSeatSupportUsd: E18.mul(50000).toBigInt() } });
    const { dao, gov } = ctx;
    expect((await gov.MIN_SEAT_SUPPORT_USD()).toString()).to.equal(E18.mul(50000).toString()); // $1,000/INV: 50 INV
    const c = await newCandidate(ctx, "h1-some");
    const small = await newCandidate(ctx, "h1-small"); // holds 90 INV after the fee
    await dao.connect(small).voteForEndorser(c.address); // ~90 INV, above 50
    await dao.connect(c).voteForEndorser(small.address); // c holds ~90 too, small gets support
    // lift small's support below the minimum by moving most of c's balance away
    await dao.connect(c).transfer(ctx.deployer.address, E18.mul(60));
    await expectError(gov.challengeEndorser(small.address), "NotEnoughVotes");
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserCandidates(c.address)).active).to.equal(true);
    expect((await gov.activeEndorserList()).length).to.equal(27);
  });

  it("full board: a challenger must beat the weakest, as before", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov } = ctx;
    expect((await gov.activeEndorserList()).length).to.equal(50);
    const zero = await newCandidate(ctx, "h1-full-zero");
    await expectError(gov.challengeEndorser(zero.address), "NotEnoughVotes");
    const strong = await newCandidate(ctx, "h1-full-strong");
    await dao.voteForEndorser(strong.address); // deployer's whole balance
    await gov.challengeEndorser(strong.address);
    expect((await gov.endorserCandidates(strong.address)).active).to.equal(true);
    expect((await gov.activeEndorserList()).length).to.equal(50);
  });

  it("the constructor rejects a zero minimum seat support", async function () {
    const ctx = await deployDaoFixture();
    const G = await ethers.getContractFactory("GovernanceManager");
    const { DEFAULT_SETTINGS, governanceConfig } = require("./fixtures");
    await expectError(
      G.deploy(ctx.deployer.address, [], governanceConfig({ ...DEFAULT_SETTINGS, minSeatSupportUsd: 0 })),
      "InvalidSettings"
    );
  });
});
