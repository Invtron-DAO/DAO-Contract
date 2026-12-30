const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  DEFAULT_SETTINGS,
  daoConfig,
  governanceConfig,
  deployDaoFixture,
  expectError,
  makeVoters,
  now,
  endorseCeo,
} = require("./fixtures");
const { assertGovernanceWiring } = require("../scripts/lib/deploy-checks");

const E18 = ethers.utils.parseUnits("1", 18);

/// A GovernanceManager (deployer's) and a DAO naming `named(gov)` as its governance, not yet wired.
async function unwired(ctx, named = (gov) => gov.address) {
  const GM = await ethers.getContractFactory("GovernanceManager");
  const gov = await GM.deploy(ctx.deployer.address, [ctx.signers[1].address], governanceConfig(DEFAULT_SETTINGS));
  const DAO = await ethers.getContractFactory("INVTRON_DAO");
  const dao = await DAO.deploy(
    ctx.mockFeed.address, ctx.deployer.address, ctx.invUsd.address, ctx.whitelist.address,
    ctx.fundingMgr.address, named(gov), ctx.buyback.address, daoConfig(DEFAULT_SETTINGS), []
  );
  return { gov, dao };
}

describe("RV09 SPLIT: GovernanceManager wiring and hooks", function () {
  it("only the GovernanceManager may call its DAO hooks", async function () {
    const { dao, signers, deployer } = await deployDaoFixture({ endorserCount: 3 });
    for (const who of [deployer, signers[1]]) {
      const d = dao.connect(who);
      await expectError(d.prepareCeoBallot(who.address, who.address, 0), "OnlyGovernance");
      await expectError(d.cancelPendingFeed(1), "OnlyGovernance");
      await expectError(d.endFeedTerm(0, true), "OnlyGovernance");
      await expectError(d.collectInvFee(signers[2].address, 1), "OnlyFundingManager");
    }
  });

  it("setDao: deployer only, once, and only a DAO that names this manager", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 3 });
    const { gov, dao } = await unwired(ctx);
    await expectError(gov.connect(ctx.signers[1]).setDao(dao.address), "OnlyDeployer");
    await expectError(gov.setDao(ethers.constants.AddressZero), "DaoAddressZero");
    await expectError(gov.setDao(ctx.dao.address), "GovernanceMismatch");
    await gov.setDao(dao.address);
    await expectError(gov.setDao(dao.address), "DaoAlreadySet");
  });

  it("initial Endorsers are seated by setDao, with the bar at the DAO's deployment price", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 3 });
    const { gov, dao } = await unwired(ctx);
    const e = ctx.signers[1].address;
    expect(await gov.isEndorser(e)).to.equal(false);
    // the price moves between the two transactions; the bar uses the DAO's recorded one ($1,000)
    await ctx.mockFeed.setLatestData(500n * 10n ** 8n, await now());
    await gov.setDao(dao.address);
    expect(await gov.isEndorser(e)).to.equal(true);
    expect((await gov.endorserBarInv(e)).toString()).to.equal(E18.mul(10).toString());
  });

  it("the deploy wiring check rejects a missing or wrong wiring", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 3 });
    const rejects = async (dao, gov) => {
      const err = await assertGovernanceWiring(dao, gov).then(() => null, (x) => x);
      expect(err && err.message).to.match(/mismatch/);
    };
    await assertGovernanceWiring(ctx.dao, ctx.gov);
    const missing = await unwired(ctx);
    await rejects(missing.dao, missing.gov);
    await rejects(ctx.dao, missing.gov);
    // a DAO that names another address cannot be wired, so the check fails for it too
    // another contract: the DAO's constructor refuses an address without code
    const wrong = await unwired(ctx, () => ctx.gov.address);
    await expectError(wrong.gov.setDao(wrong.dao.address), "GovernanceMismatch");
    await rejects(wrong.dao, wrong.gov);
  });

  it("a CEO ballot locks the holder's whole balance in the token", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, verify } = ctx;
    const [c, v] = await makeVoters(ctx, 2, "100", "split");
    await verify(c.address);
    await dao.connect(c).approve(dao.address, E18);
    await gov.connect(c).applyForCeo();
    await endorseCeo(ctx, 1);
    await gov.connect(v).voteOnCeoByUser(1, true, v.address);
    expect((await dao.lockedBalanceForCeoVote(v.address)).toString()).to.equal(E18.mul(100).toString());
    expect((await dao.totalLockedTokens()).toString()).to.equal(E18.mul(100).toString());
    await expectError(dao.connect(v).transfer(c.address, 1), "TokensLocked");
  });
});
