const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  DEFAULT_SETTINGS,
  governanceConfig,
  deployDaoFixture,
  openFundingRequest,
  makeVoters,
  castVote,
  toAfterVoting,
  deadlineOf,
  timeTo,
  endorseCeo,
  expectError,
  now,
} = require("./fixtures");

const units = (v) => ethers.utils.parseUnits(v, 18);
const ZERO = ethers.constants.AddressZero;
const HASH = ethers.utils.id("x");

/// A signer for a contract's own address, to call as that contract would.
async function asContract(contract) {
  await ethers.provider.send("hardhat_impersonateAccount", [contract.address]);
  await ethers.provider.send("hardhat_setBalance", [contract.address, "0x56BC75E2D63100000"]);
  return ethers.getSigner(contract.address);
}

/// Each call reverts with `error` for every caller, before it looks at its arguments.
async function rejects(contract, callers, calls, error) {
  for (const who of callers) {
    for (const [name, args] of calls) {
      try {
        await expectError(contract.connect(who)[name](...args), error).catch((e) => {
          // Hardhat does not always name the error; its selector is then in the message.
          if (!e.message.includes(ethers.utils.id(`${error}()`).slice(0, 10))) throw e;
        });
      } catch (e) {
        throw new Error(`${name} by ${await who.getAddress()}: ${e.message}`);
      }
    }
  }
}

// INT-10: access checks that no test exercised.
describe("RV09 TESTS: manager-only functions reject every other caller", function () {
  let ctx, outsiders, gov, fundingMgr;
  before(async function () {
    ctx = await deployDaoFixture({ endorserCount: 6 });
    const [stranger] = await makeVoters(ctx, 1, "100", "access");
    // the E-CEO (also the deployer and treasury), a seated Endorser and a plain holder
    outsiders = [ctx.deployer, ctx.signers[1], stranger];
    gov = await asContract(ctx.gov);
    fundingMgr = await asContract(ctx.fundingMgr);
  });

  it("the GovernanceManager's DAO hooks", async function () {
    const { dao, signers } = ctx;
    const a = signers[2].address;
    await rejects(
      dao,
      [...outsiders, fundingMgr],
      [
        ["prepareCeoBallot", [a, a, 0]],
        ["cancelPendingFeed", [1]],
        ["proposeFeedByEndorsers", [ctx.mockFeed.address]],
        ["endFeedTerm", [0, true]],
        ["setGovernanceLock", [a, 0]],
        ["clearVotingDelegate", [a]],
        ["lockSupport", [a]],
        ["setExchangeBrake", [0, true]],
      ],
      "OnlyGovernance"
    );
  });

  it("the FundingManagerContract's DAO hooks", async function () {
    const { dao, signers } = ctx;
    const a = signers[2].address;
    await rejects(
      dao,
      [...outsiders, gov],
      [
        ["prepareFundingVote", [a, a]],
        ["lockTokensForFunding", [a, 0]],
        ["mintGovByManager", [a, 1]],
        ["mintInvUsdByManager", [a, 1]],
        ["seedExchangeRemaining", [0, 1, 10]],
      ],
      "OnlyFundingManager"
    );
  });

  it("the fee collection that both managers share", async function () {
    const { dao, signers } = ctx;
    const payer = signers[2];
    // even with an allowance in place nobody else can move the payer's INV
    await dao.connect(payer).approve(dao.address, units("1"));
    await rejects(dao, outsiders, [["collectInvFee", [payer.address, 1]]], "OnlyFundingManager");
    for (const manager of [gov, fundingMgr]) await (await dao.connect(manager).collectInvFee(payer.address, 1)).wait();
    expect((await dao.allowance(payer.address, dao.address)).toString()).to.equal(units("1").sub(2).toString());
  });

  it("the GovernanceManager-only functions of WhitelistManager", async function () {
    const { whitelist, signers } = ctx;
    const a = signers[2].address;
    await rejects(
      whitelist,
      [...outsiders, fundingMgr],
      [
        ["setVerifierInVacancy", [a, true]],
        ["cancelRevocation", [a]],
      ],
      "OnlyGovernance"
    );
  });

  it("the FundingManagerContract-only function of GovernanceManager", async function () {
    const { signers } = ctx;
    const dao = await asContract(ctx.dao);
    await rejects(ctx.gov, [...outsiders, dao], [["endorseFunding", [signers[2].address, 0, 0]]], "OnlyFundingManager");
  });

  it("INV-USD is minted and burned by the DAO only", async function () {
    const { invUsd, signers } = ctx;
    const a = signers[2].address;
    await rejects(
      invUsd,
      [...outsiders, gov, fundingMgr],
      [
        ["mint", [a, 1]],
        ["burnFrom", [a, 1]],
        ["transferOwnership", [a]],
      ],
      "OnlyDao"
    );
  });
});

describe("RV09 TESTS: conversion errors", function () {
  const SIZE = 10e6; // a $10 raise
  const ISSUED = units("10"); // the INV-USD it issues (18 decimals)
  const refreshFeed = async (feed) => feed.pushRound(1000n * 10n ** 8n, (await now()) - 3600);

  /// An Executed request of a proposer who is not the E-CEO, with the daily limit at `percent`.
  async function executed(percent) {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr, signers } = ctx;
    const proposer = signers[1];
    if (percent !== undefined) await dao.setDailyLimitPercent(percent);
    await dao.transfer(proposer.address, units("10"));
    const id = await openFundingRequest(ctx, { softCapAmount: SIZE, hardCapAmount: SIZE }, proposer);
    for (const v of await makeVoters(ctx, 10)) await castVote(fundingMgr, v, id, v.address, true);
    await toAfterVoting(fundingMgr, id);
    await fundingMgr.releaseFundingRequest(id);
    await fundingMgr.mintTokensForFundingRequest(id);
    await refreshFeed(ctx.mockFeed);
    return { ...ctx, id, proposer };
  }

  it("only the request's proposer may convert, not even the E-CEO", async function () {
    const { dao, invUsd, id, proposer, deployer, signers } = await executed();
    for (const who of [deployer, signers[2]]) {
      await expectError(dao.connect(who).exchangeInvUsdForInv(id, 1000), "OnlyProposer");
    }
    expect((await invUsd.balanceOf(proposer.address)).toString()).to.equal(ISSUED.toString());
    await (await dao.connect(proposer).exchangeInvUsdForInv(id, 1000)).wait();
  });

  it("an amount above what remains is refused, also when it is above the daily limit too", async function () {
    const { dao, id, proposer } = await executed();
    await expectError(dao.connect(proposer).exchangeInvUsdForInv(id, ISSUED.add(1)), "AmountExceedsRemaining");
  });

  it("the whole amount converts once; after that nothing remains", async function () {
    const { dao, id, proposer } = await executed(100);
    const convert = (amount) => dao.connect(proposer).exchangeInvUsdForInv(id, amount);
    await (await convert(ISSUED.sub(1000))).wait();
    await expectError(convert(1001), "AmountExceedsRemaining");
    await (await convert(1000)).wait();
    expect((await dao.getExchangeState(id)).remaining.toString()).to.equal("0");
    await expectError(convert(1), "AmountExceedsRemaining");
  });
});

describe("RV09 TESTS: proxy restrictions and signature errors", function () {
  let ctx, dao;
  before(async function () {
    ctx = await deployDaoFixture({ endorserCount: 6 });
    dao = ctx.dao;
  });

  async function sign(holder, delegatee, { nonce, deadline } = {}) {
    const { chainId } = await ethers.provider.getNetwork();
    const message = {
      delegatee,
      nonce: nonce ?? (await dao.nonces(holder.address)),
      deadline: deadline ?? (await now()) + 3600,
    };
    const signature = await holder._signTypedData(
      { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address },
      { DelegateVP: [{ name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      message
    );
    const { v, r, s } = ethers.utils.splitSignature(signature);
    return [delegatee, message.nonce, message.deadline, v, r, s];
  }
  const submit = async (args) => (await dao.delegateVPbySig(...args)).wait();

  it("the sitting E-CEO and a seated Endorser cannot name another wallet, but can name none", async function () {
    const { deployer, signers, gov } = ctx;
    const proxy = signers[10].address;
    expect(await gov.currentCeo()).to.equal(deployer.address);
    await expectError(submit(await sign(deployer, proxy)), "CeoCannotDelegateToOthers");
    expect(await gov.isEndorser(signers[1].address)).to.equal(true);
    await expectError(submit(await sign(signers[1], proxy)), "EndorserCannotDelegateToOthers");
    for (const holder of [deployer, signers[1]]) {
      await submit(await sign(holder, holder.address));
      await submit(await sign(holder, ZERO));
      expect(await dao.votingDelegate(holder.address)).to.equal(ZERO);
    }
  });

  it("a signature past its deadline is refused", async function () {
    const [holder, proxy] = await makeVoters(ctx, 2, "1", "expired");
    const args = await sign(holder, proxy.address, { deadline: (await now()) + 100 });
    await timeTo(args[2] + 1);
    await expectError(dao.delegateVPbySig(...args), "SignatureExpired");
    expect((await dao.nonces(holder.address)).toString()).to.equal("0");
    expect(await dao.votingDelegate(holder.address)).to.equal(ZERO);
  });

  it("a signature cannot be replayed, and one with a future nonce is refused", async function () {
    const [holder, proxy] = await makeVoters(ctx, 2, "1", "nonce");
    const first = await sign(holder, proxy.address);
    await submit(first);
    await (await dao.connect(holder).revokeVotingDelegate()).wait();
    await expectError(dao.delegateVPbySig(...first), "InvalidNonce");
    await expectError(dao.delegateVPbySig(...(await sign(holder, proxy.address, { nonce: 2 }))), "InvalidNonce");
    // the refused attempts consumed nothing
    expect((await dao.nonces(holder.address)).toString()).to.equal("1");
    expect(await dao.votingDelegate(holder.address)).to.equal(ZERO);
    await submit(await sign(holder, proxy.address));
  });
});

describe("RV09 TESTS: board limits and circulating supply", function () {
  it("the GovernanceManager takes 50 initial Endorsers and no more", async function () {
    const [deployer] = await ethers.getSigners();
    const GM = await ethers.getContractFactory("GovernanceManager");
    const list = Array.from({ length: 51 }, (_, i) => ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(1000 + i), 20)));
    const deploy = (n) => GM.deploy(deployer.address, list.slice(0, n), governanceConfig(DEFAULT_SETTINGS));
    await expectError(deploy(51), "TooManyInitialEndorsers");
    await (await deploy(50)).deployed();
  });

  it("a seated Endorser cannot be seated a second time", async function () {
    const { gov, signers } = await deployDaoFixture({ endorserCount: 6 });
    await expectError(gov.challengeEndorser(signers[1].address), "CandidateAlreadyActive");
    expect((await gov.activeEndorserList()).filter((a) => a === signers[1].address).length).to.equal(1);
  });

  it("getCirculatingSupply leaves out vote-locked INV once, until the lock is cleared", async function () {
    const ctx = await deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    const supply = await dao.totalSupply();
    // the Endorser bars are locked by the governance lock, which is not counted
    expect((await dao.getCirculatingSupply()).toString()).to.equal(supply.toString());

    const id = await openFundingRequest(ctx);
    const second = await openFundingRequest(ctx);
    const [a, b] = await makeVoters(ctx, 2, "100", "circulating");
    const supplyNow = await dao.totalSupply();
    const circulating = async () => (await dao.getCirculatingSupply()).toString();

    await castVote(fundingMgr, a, id, a.address, true);
    expect(await circulating()).to.equal(supplyNow.sub(units("100")).toString());
    await castVote(fundingMgr, a, second, a.address, false); // the same tokens again
    expect(await circulating()).to.equal(supplyNow.sub(units("100")).toString());
    await castVote(fundingMgr, b, id, b.address, true);
    expect(await circulating()).to.equal(supplyNow.sub(units("200")).toString());

    // an expired lock stays counted until the holder's balance is next touched or it clears the lock itself
    await timeTo((await deadlineOf(fundingMgr, second)) + 30 * 24 * 3600);
    expect(await circulating()).to.equal(supplyNow.sub(units("200")).toString());
    await (await dao.connect(a).unlockYourTokens()).wait();
    expect(await circulating()).to.equal(supplyNow.sub(units("100")).toString());
    await (await dao.connect(b).transfer(a.address, 1)).wait();
    expect(await circulating()).to.equal(supplyNow.toString());
  });
});

// The largest branches that solidity-coverage showed as never taken.
describe("RV09 TESTS: the conversion brake during a handover", function () {
  const DAY = 24 * 3600;

  it("can be neither opened nor voted on; a vote after the election's deadline is refused too", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, signers, mockFeed } = ctx;
    const refresh = async () => mockFeed.setLatestData(1000n * 10n ** 8n, await now());

    const ids = [];
    for (let i = 0; i < 2; i++) ids.push(await openFundingRequest(ctx, { softCapAmount: 10e6, hardCapAmount: 10e6 }));
    const funders = await makeVoters(ctx, 10);
    for (const id of ids) for (const v of funders) await castVote(fundingMgr, v, id, v.address, true);
    for (const id of ids) {
      await toAfterVoting(fundingMgr, id);
      await (await fundingMgr.releaseFundingRequest(id)).wait();
      await (await fundingMgr.mintTokensForFundingRequest(id)).wait();
    }
    const [open, untouched] = ids;

    await refresh();
    const [candidate, voter, late] = await makeVoters(ctx, 3, "200", "handover");
    await ctx.verify(candidate.address);
    await dao.connect(candidate).approve(dao.address, units("1"));
    await gov.connect(candidate).applyForCeo();
    await endorseCeo(ctx, 1);
    await gov.openExchangeBrake(open, true);
    await (await gov.connect(signers[1]).voteOnExchangeBrake(open, true)).wait();
    await gov.connect(voter).voteOnCeoByUser(1, true, voter.address);
    await timeTo((await gov.ceoApplicationDeadline(1)).toNumber());
    await expectError(gov.connect(late).voteOnCeoByUser(1, false, late.address), "CeoVotingEnded");
    await gov.finalizeCeoVote(1);
    expect(await gov.electedCeo()).to.equal(candidate.address);

    await expectError(gov.openExchangeBrake(untouched, true), "CeoHandoverFreeze");
    await expectError(gov.connect(signers[2]).voteOnExchangeBrake(open, true), "CeoHandoverFreeze");
    expect(await dao.exchangeBraked(open)).to.equal(false);

    // the successor takes office: the opening ends with the old term, and its votes are no longer counted
    expect((await gov.exchangeBrakeVotesCounted(open)).toString()).to.equal("1");
    await timeTo((await gov.electedCeoTimestamp()).toNumber() + 15 * DAY);
    await (await gov.activateElectedCeo()).wait();
    expect(await gov.exchangeBrakeOpen(open)).to.equal(false);
    expect((await gov.exchangeBrakeVotesCounted(open)).toString()).to.equal("0");
  });

  it("no revocation votes are counted when no revocation is pending", async function () {
    const { gov, signers } = await deployDaoFixture({ endorserCount: 3 });
    expect((await gov.revocationCancelVotesCounted(signers[1].address)).toString()).to.equal("0");
  });
});
