const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture,
  daoConfig,
  governanceConfig,
  fundingConfig,
  DEFAULT_SETTINGS,
  makeVoters,
  endorseCeo,
  openFundingRequest,
  castVote,
  eventsOf,
  expectError,
  now,
  ROLE_ENDORSER,
} = require("./fixtures");

const units = (v) => ethers.utils.parseUnits(v, 18);
const ZERO = ethers.constants.AddressZero;

/// Arguments of delegateVPbySig for a proxy from `holder` to `delegatee`.
async function signProxy(dao, holder, delegatee) {
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = await dao.nonces(holder.address);
  const deadline = (await now()) + 30 * 24 * 3600;
  const sig = await holder._signTypedData(
    { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address },
    { DelegateVP: [{ name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    { delegatee, nonce, deadline }
  );
  const { v, r, s } = ethers.utils.splitSignature(sig);
  return [delegatee, nonce, deadline, v, r, s];
}

// TOK-4 / END-5 / INT-5: a proxy signed before taking a role stayed active.
describe("RV09 PROXY: taking a role deletes the voting proxy", function () {
  this.timeout(600000);

  let seq = 0;
  async function pair(ctx, amount = "100") {
    const [holder, proxy] = await makeVoters(ctx, 2, amount, `proxy-${seq++}`);
    await ctx.verify(holder.address);
    await (await ctx.dao.delegateVPbySig(...(await signProxy(ctx.dao, holder, proxy.address)))).wait();
    expect(await ctx.dao.votingDelegate(holder.address)).to.equal(proxy.address);
    return [holder, proxy];
  }
  function expectRevoked(ctx, rc, holder, proxy) {
    const [event, ...rest] = eventsOf(ctx.dao, rc, "VotingDelegateRevoked");
    expect(rest).to.be.empty;
    expect(event.args.holder).to.equal(holder.address);
    expect(event.args.previousDelegate).to.equal(proxy.address);
  }
  const apply = async (ctx, c) => {
    await ctx.dao.connect(c).approve(ctx.dao.address, units("1"));
    return (await ctx.gov.connect(c).applyForCeo()).wait();
  };
  const register = async (ctx, c) => {
    await ctx.dao.connect(c).approve(ctx.dao.address, units("1"));
    await ctx.gov.connect(c).registerEndorserCandidate();
  };

  it("applying for E-CEO deletes it; the old delegate can no longer cast for the wallet", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr } = ctx;
    const [other] = await makeVoters(ctx, 1, "100", "proxy-other");
    await ctx.verify(other.address);
    const [cand, proxy] = await pair(ctx);
    const request = await openFundingRequest(ctx);
    await apply(ctx, other);
    await endorseCeo(ctx, 1);

    const rc = await apply(ctx, cand);
    expectRevoked(ctx, rc, cand, proxy);
    expect(await dao.votingDelegate(cand.address)).to.equal(ZERO);
    await expectError(gov.connect(proxy).voteOnCeoByUser(1, true, cand.address), "NotAuthorizedDelegate");
    await expectError(castVote(fundingMgr, proxy, request, cand.address, true), "NotAuthorizedDelegate");
    await gov.connect(cand).voteOnCeoByUser(1, false, cand.address); // the holder still votes itself
  });

  it("being seated by a third party deletes it", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers } = ctx;
    const [cand, proxy] = await pair(ctx);
    const [backer] = await makeVoters(ctx, 1, "1", `proxy-backer-${seq++}`);
    await register(ctx, cand);
    await dao.connect(backer).voteForEndorser(cand.address);
    expect(await dao.votingDelegate(cand.address)).to.equal(proxy.address); // registering alone keeps it

    const rc = await (await gov.connect(signers[5]).challengeEndorser(cand.address)).wait();
    expectRevoked(ctx, rc, cand, proxy);
    expect(await dao.votingDelegate(cand.address)).to.equal(ZERO);
    const request = await openFundingRequest(ctx);
    await expectError(castVote(fundingMgr, proxy, request, cand.address, true), "NotAuthorizedDelegate");
    await expectError(
      dao.delegateVPbySig(...(await signProxy(dao, cand, proxy.address))),
      "EndorserCannotDelegateToOthers"
    );
  });

  it("a signature made before applying but not yet submitted is refused while a candidate", async function () {
    const ctx = await deployDaoFixture();
    const [cand, proxy] = await makeVoters(ctx, 2, "100", "proxy-late");
    await ctx.verify(cand.address);
    const signed = await signProxy(ctx.dao, cand, proxy.address);
    const rc = await apply(ctx, cand);
    expect(eventsOf(ctx.dao, rc, "VotingDelegateRevoked")).to.be.empty; // there was none to delete
    await expectError(ctx.dao.delegateVPbySig(...signed), "CeoCannotDelegateToOthers");
  });

  it("a proxy signed by an initial Endorser before setDao is deleted when it is seated", async function () {
    const [deployer, endorser, proxy] = await ethers.getSigners();
    const s = DEFAULT_SETTINGS;
    const deploy = async (name, ...args) => (await (await ethers.getContractFactory(name)).deploy(...args)).deployed();
    const feed = await deploy("MockV3Aggregator", 8, 1000n * 10n ** 8n);
    const invUsd = await deploy("InvUsdToken");
    const whitelist = await deploy("WhitelistManager");
    const fundingMgr = await deploy("FundingManagerContract", fundingConfig(s));
    const gov = await deploy("GovernanceManager", deployer.address, [endorser.address], governanceConfig(s));
    const buyback = await deploy(
      "BuybackManager", (await deploy("MockStablecoin", 6)).address, (await deploy("MockUniswapV2Factory")).address
    );
    const dao = await deploy(
      "INVTRON_DAO", feed.address, deployer.address, invUsd.address, whitelist.address, fundingMgr.address,
      gov.address, buyback.address, daoConfig(s), []
    );
    await dao.delegateVPbySig(...(await signProxy(dao, endorser, proxy.address)));
    const rc = await (await gov.setDao(dao.address)).wait();
    expectRevoked({ dao }, rc, endorser, proxy);
    expect(await dao.votingDelegate(endorser.address)).to.equal(ZERO);
  });

  it("only the GovernanceManager may delete another wallet's proxy", async function () {
    const ctx = await deployDaoFixture();
    const [holder] = await pair(ctx);
    await expectError(ctx.dao.clearVotingDelegate(holder.address), "OnlyGovernance");
  });
});
