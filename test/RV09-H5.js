const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const checks = require("../scripts/lib/deploy-checks");
const { expectError } = fx;

const E18 = (x) => ethers.utils.parseUnits(String(x), 18);
const U = (x) => x * 1e6;
const ZERO = ethers.constants.AddressZero;

/// A funded wallet known before deployment, so that it can be on the list.
async function wallet(tag) {
  const w = new ethers.Wallet(ethers.utils.id(`h5-${tag}`), ethers.provider);
  await ethers.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
  return w;
}

/// The deployer (it receives the whole supply) and a custody wallet with 1M INV are on the list.
async function setup() {
  const [deployer] = await ethers.getSigners();
  const custody = await wallet("custody");
  const listed = [deployer.address, custody.address];
  const ctx = await fx.deployDaoFixture({ settings: { nonVotingWallets: listed }, endorserCount: 4 });
  await ctx.dao.transfer(custody.address, E18(1000000));
  const [founder, holder] = await fx.makeVoters(ctx, 2, "1000", "h5");
  await ctx.verify(founder.address);
  return { ...ctx, custody, founder, holder, listed };
}

async function signDelegation(dao, signer, delegatee) {
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = await dao.nonces(signer.address);
  const deadline = (await fx.now()) + 3600;
  const sig = await signer._signTypedData(
    { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address },
    { DelegateVP: [{ name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    { delegatee, nonce, deadline }
  );
  const s = ethers.utils.splitSignature(sig);
  return [delegatee, nonce, deadline, s.v, s.r, s.s];
}
const delegate = async (dao, signer, delegatee) => dao.delegateVPbySig(...(await signDelegation(dao, signer, delegatee)));

/// An active funding request by `founder`.
const openRequest = (ctx) => fx.openFundingRequest(ctx, { softCapAmount: U(1000), hardCapAmount: U(2000) }, ctx.founder);

/// An application of a fresh candidate, in its holder vote.
async function openElection(ctx) {
  const [candidate] = await fx.makeVoters(ctx, 1, "100", "h5-candidate");
  await ctx.verify(candidate.address);
  await ctx.dao.connect(candidate).approve(ctx.dao.address, E18(10));
  await ctx.gov.connect(candidate).applyForCeo();
  await fx.endorseCeo(ctx, 1);
  return 1;
}

describe("RV09 H5: the wallets holding undistributed and unvested INV cannot vote", function () {
  it("lists the wallets at deployment, with one event each", async function () {
    const ctx = await setup();
    for (const a of ctx.listed) expect(await ctx.dao.isNonVoting(a)).to.equal(true);
    expect(await ctx.dao.isNonVoting(ctx.holder.address)).to.equal(false);
    const rc = await ctx.dao.deployTransaction.wait();
    expect(fx.eventsOf(ctx.dao, rc, "NonVotingWalletListed").map((e) => e.args.wallet)).to.deep.equal(ctx.listed);
  });

  it("rejects a zero, repeated or too long list", async function () {
    const ctx = await fx.deployDaoFixture({ endorserCount: 3 });
    const deploy = (list) => fx.deployDaoFixture({ endorserCount: 3, settings: { nonVotingWallets: list } });
    const a = ctx.signers[5].address;
    await expectError(deploy([ZERO]), "InvalidNonVotingList");
    await expectError(deploy([a, a]), "InvalidNonVotingList");
    const many = Array.from({ length: 101 }, () => ethers.Wallet.createRandom().address);
    expect((await ctx.dao.MAX_NON_VOTING_WALLETS()).toNumber()).to.equal(100);
    await expectError(deploy(many), "InvalidNonVotingList");
    const full = await deploy(many.slice(0, 100));
    expect(await full.dao.isNonVoting(many[99])).to.equal(true);
  });

  it("a listed wallet cannot vote on a funding request: itself, through a proxy, or as a proxy", async function () {
    const ctx = await setup();
    const { dao, fundingMgr: fm, custody, holder, deployer } = ctx;
    const id = await openRequest(ctx);

    for (const w of [deployer, custody]) {
      for (const inFavor of [true, false]) {
        await expectError(fm.connect(w).voteOnFundingByUser(id, inFavor, w.address), "NonVotingWallet");
      }
    }
    // A proxy signed by a listed holder does not bring its INV into the vote.
    await delegate(dao, custody, holder.address);
    await expectError(fm.connect(holder).voteOnFundingByUser(id, true, custody.address), "NonVotingWallet");
    // Nobody can name a listed wallet, so it cannot cast for another holder either.
    await expectError(delegate(dao, holder, custody.address), "NonVotingWallet");
    await expectError(fm.connect(custody).voteOnFundingByUser(id, true, holder.address), "NotAuthorizedDelegate");

    expect((await fm.raisedAmount(id)).toNumber()).to.equal(0);
    expect((await fm.forVoterCount(id)).toNumber()).to.equal(0);
  });

  it("a listed wallet cannot vote in an E-CEO election: itself, through a proxy, or as a proxy", async function () {
    const ctx = await setup();
    const { dao, gov, custody, holder, deployer } = ctx;
    const id = await openElection(ctx);

    for (const w of [deployer, custody]) {
      await expectError(gov.connect(w).voteOnCeoByUser(id, true, w.address), "NonVotingWallet");
    }
    await delegate(dao, custody, holder.address);
    await expectError(gov.connect(holder).voteOnCeoByUser(id, true, custody.address), "NonVotingWallet");
    await expectError(delegate(dao, holder, custody.address), "NonVotingWallet");
    await expectError(gov.connect(custody).voteOnCeoByUser(id, true, holder.address), "NotAuthorizedDelegate");

    const app = await gov.ceoApplications(id);
    expect(app.userVotesFor.toString()).to.equal("0");
  });

  it("a listed wallet cannot back a candidate, also after it receives more INV", async function () {
    const ctx = await setup();
    const { dao, gov, custody, deployer } = ctx;
    const [candidate] = await fx.makeVoters(ctx, 1, "100", "h5-endorser");
    await ctx.verify(candidate.address);
    await dao.connect(candidate).approve(dao.address, E18(10));
    await gov.connect(candidate).registerEndorserCandidate();

    for (const w of [deployer, custody]) {
      await expectError(dao.connect(w).voteForEndorser(candidate.address), "NonVotingWallet");
    }
    await dao.transfer(custody.address, E18(5));
    expect((await dao.endorserSupport(candidate.address)).toString()).to.equal("0");
    expect((await dao.endorserVoterWeight(custody.address)).toString()).to.equal("0");
  });

  it("a listed wallet still holds, transfers, pays fees and burns; the INV votes once it has moved", async function () {
    const ctx = await setup();
    const { dao, fundingMgr: fm, custody, holder } = ctx;
    await ctx.verify(custody.address);

    // Pays the request fee as a proposer.
    const before = await dao.balanceOf(custody.address);
    const id = await fx.openFundingRequest(ctx, { softCapAmount: U(1000), hardCapAmount: U(2000) }, custody);
    expect((await dao.balanceOf(custody.address)).lt(before)).to.equal(true);
    await dao.connect(custody).burn(E18(1));

    await dao.connect(custody).transfer(holder.address, E18(500000));
    await fm.connect(holder).voteOnFundingByUser(id, true, holder.address);
    expect((await fm.forVoterCount(id)).toNumber()).to.equal(1);
    expect((await fm.raisedAmount(id)).gt(0)).to.equal(true);
  });

  it("a listed wallet earns no reward", async function () {
    const ctx = await setup();
    const { fundingMgr: fm, custody } = ctx;
    const id = await openRequest(ctx);
    // One ballot counts for at most a tenth of the soft cap, so ten voters are needed.
    const voters = await fx.makeVoters(ctx, 10, "20000", "h5-voter");
    for (const v of voters) await fm.connect(v).voteOnFundingByUser(id, true, v.address);
    const [voter] = voters;
    await fx.toAfterVoting(fm, id);
    await fm.releaseFundingRequest(id);
    await fm.mintTokensForFundingRequest(id);
    await fm.connect(voter).claimReward(id);
    await expectError(fm.connect(custody).claimReward(id), "AddressDidNotVote");
  });

  it("the mainnet check requires the deployer on the list", function () {
    const e = Array.from({ length: 26 }, () => ethers.Wallet.createRandom().address);
    const deployer = ethers.Wallet.createRandom().address;
    const env = {
      _priceFeedAddress: ethers.Wallet.createRandom().address, _initialCeo: e[0], _treasuryOwner: e[1], _initialEndorsers: e.join(","),
      _minForVoters: "200", _minCeoVoters: "200", _endorserVotesForCeoPass: "14", _endorserVotesForFundingPass: "14",
      _baseRateBps: "5", _maxRateBps: "50", _maturationDays: "365", _poddSharePct: "22", _minCountedHoldingUsd: "500000000", _verifiers: ethers.Wallet.createRandom().address,
      _minSoftCap: "1000000000", _minDaoShareBps: "500", _maxDaoShareBps: "1000", _minValidPrice: "1000000000000", _maxPriceAge: "86400", _yearlyMintCapBps: "500",
      _conversionFeeBps: "100", _minSeatSupportUsd: "10000000000000000000000", _ceoRemovalVotes: "10",
      _minCeoVoteValueUsd: "100000000000000000000",
      _stablecoin: checks.MAINNET_STABLECOIN, _uniswapV2Factory: checks.MAINNET_UNISWAP_V2_FACTORY,
    };
    const check = (list) => checks.mainnetSettings({ ...env, _nonVotingWallets: list }, deployer);
    expect(() => check(e[2])).to.throw(/deployer/);
    expect(() => check(`${e[2]},${deployer},${e[2]}`)).to.throw(/Duplicate/);
    expect(() => check(`${deployer},${ZERO}`)).to.throw(/zero/i);
    expect(() => check([deployer, ...Array.from({ length: 100 }, () => ethers.Wallet.createRandom().address)].join(","))).to.throw(/At most 100/);
    expect(check(`${e[2]}, ${deployer.toLowerCase()}`).nonVotingWallets).to.deep.equal([e[2], deployer.toLowerCase()]);
  });
});
