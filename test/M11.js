const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { deployDaoFixture, expectError } = require("./fixtures");

describe("M-11 setDao by the deployer only", function () {
  it("a stranger cannot wire or front-run setDao", async function () {
    const Wl = await ethers.getContractFactory("WhitelistManager");
    const wl = await Wl.deploy();
    await wl.deployed();
    const [deployer, stranger] = await ethers.getSigners();
    expect(await wl.deployer()).to.equal(deployer.address);
    await expectError(wl.connect(stranger).setDao(stranger.address), "OnlyDeployer", wl);
    await expectError(wl.setDao(ethers.constants.AddressZero), "DaoAddressZero", wl);
    // The DAO names the GovernanceManager, which setDao reads, so it must be a real DAO.
    const { dao } = await deployDaoFixture();
    const rc = await (await wl.setDao(dao.address)).wait();
    const ev = rc.events.find((e) => e.event === "DaoSet");
    expect(ev.args.dao).to.equal(dao.address);
    await expectError(wl.setDao(dao.address), "DaoAlreadySet", wl);
  });

  it("FundingManagerContract: same rules", async function () {
    const { fundingMgr, dao, signers } = await deployDaoFixture();
    const [deployer, stranger] = signers;
    expect(await fundingMgr.deployer()).to.equal(deployer.address);
    expect(await fundingMgr.dao()).to.equal(dao.address);
    await expectError(fundingMgr.connect(stranger).setDao(stranger.address), "OnlyDeployer", fundingMgr);
    await expectError(fundingMgr.setDao(stranger.address), "DaoAlreadySet", fundingMgr);
  });
});
