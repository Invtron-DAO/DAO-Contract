const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, expectError, increaseTime } = require("./fixtures");

describe("N1: the E-CEO cannot disable feed cancel or removal votes by revoking verification", function () {
  it("revoked Endorsers can still cancel a feed swap", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers } = ctx;
    const bad = await (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
    await dao.proposePriceFeed(bad.address);
    for (let i = 1; i < 16; i++) await whitelist.revokeVerification(signers[i].address);
    expect(await gov.isEligibleEndorser(signers[1].address)).to.equal(true); // O-2: seat + holding only
    for (let i = 1; i < 15; i++) await gov.connect(signers[i]).cancelPriceFeed(); // 14 of 26
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
  });

  it("revoked Endorsers can still vote to remove the E-CEO", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, whitelist, signers } = ctx;
    for (let i = 1; i <= 14; i++) await whitelist.revokeVerification(signers[i].address);
    for (let i = 1; i <= 14; i++) await gov.connect(signers[i]).voteToRemoveCeo(); // 14 of 26 (O-4)
    expect(await gov.currentCeo()).to.equal(ethers.constants.AddressZero);
  });

  it("non-Endorsers still cannot vote", async function () {
    const { dao, gov, signers } = await deployDaoFixture({ endorserCount: 3 });
    await expectError(gov.connect(signers[5]).voteToRemoveCeo(), "OnlyEndorser");
  });
});
