const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, increaseTime } = require("./fixtures");

describe("I-1 cleanup", function () {
  it("CEO application ids start at 1 and activeCeoApplication 0 means none", async function () {
    const { dao, gov, signers, verify } = await deployDaoFixture();
    const c = signers[1];
    await verify(c.address);
    await dao.transfer(c.address, ethers.utils.parseUnits("100", 18));
    expect((await gov.nextCeoApplicationId()).toNumber()).to.equal(1);
    expect((await gov.activeCeoApplication(c.address)).toNumber()).to.equal(0);
    await dao.connect(c).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(c).applyForCeo();
    expect((await gov.activeCeoApplication(c.address)).toNumber()).to.equal(1);
    expect((await gov.nextCeoApplicationId()).toNumber()).to.equal(2);
  });

  it("late endorser CEO vote just reverts; expiry still defeats the application", async function () {
    const { dao, gov, signers, verify } = await deployDaoFixture();
    const c = signers[1];
    await verify(c.address);
    await dao.transfer(c.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(c).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(c).applyForCeo();
    await increaseTime(72 * 3600 + 1);
    await expect(gov.voteOnCeoByEndorser(1)).to.be.rejected;
    expect((await gov.ceoApplications(1)).status).to.equal(0); // still Pending: nothing was written
    await gov.expireCeoApplication(1);
    expect((await gov.activeCeoApplication(c.address)).toNumber()).to.equal(0);
  });

  it("removed members are gone from the ABI", async function () {
    const { dao, gov } = await deployDaoFixture();
    expect(dao.lowestActiveEndorser).to.equal(undefined);
  });
});
