const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture, makeVoters, endorseCeo, expectError, eventsOf, sellBelowBar, increaseTime, now,
  makeCommitment, ROLE_ALL, ROLE_CEO, YEAR,
} = require("./fixtures");

const ZERO = ethers.constants.AddressZero;
const units = (v) => ethers.utils.parseUnits(v, 18);
const DAY = 24 * 3600;

// Six Endorsers (deployer and signers 1..5): 4 votes are a majority; the minimum is 3 unless set otherwise.
async function setup(settings) {
  const ctx = await deployDaoFixture({ endorserCount: 6, settings });
  const wallets = await makeVoters(ctx, 4, "100", "h1");
  const [verifier, cand, voter, other] = wallets;
  return { ...ctx, verifier, cand, voter, other };
}

const vote = (ctx, i, who, allowed) => ctx.gov.connect(ctx.signers[i]).voteOnVacancyVerifier(who, allowed);

async function carry(ctx, who, allowed, voters = [1, 2, 3, 4]) {
  for (const i of voters) await (await vote(ctx, i, who, allowed)).wait();
}

async function removeCeo(ctx) {
  for (const i of [1, 2, 3, 4]) await ctx.gov.connect(ctx.signers[i]).voteToRemoveCeo();
  expect(await ctx.gov.currentCeo()).to.equal(ZERO);
}

const record = async (ctx, verifier, wallet, roles = ROLE_ALL) =>
  ctx.whitelist.connect(verifier).recordVerification(wallet.address, roles, (await now()) + YEAR, makeCommitment(wallet.address));

/// Apply, endorse, win and take office.
async function elect(ctx, cand, voter) {
  const { dao, gov } = ctx;
  await dao.connect(cand).approve(dao.address, units("1"));
  await gov.connect(cand).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  await endorseCeo(ctx, id);
  await gov.connect(voter).voteOnCeoByUser(id, true, voter.address);
  await increaseTime(4 * DAY);
  await gov.finalizeCeoVote(id);
  await increaseTime(16 * DAY);
  await gov.activateElectedCeo();
  expect(await gov.currentCeo()).to.equal(cand.address);
}

describe("RV09 H1: the Endorsers appoint and dismiss verifiers while the E-CEO seat is empty", function () {
  this.timeout(600000);

  // PoC CEO-1 / INT-1 / ECO-2
  it("recovers after the E-CEO revokes the E-CEO records, dismisses every verifier and is removed", async function () {
    const ctx = await setup();
    const { dao, gov, whitelist, signers, deployer, verifier, cand, voter } = ctx;
    await whitelist.setVerifier(signers[9].address, true);
    for (const a of signers.slice(0, 6)) await whitelist.revokeVerification(a.address);
    await whitelist.setVerifier(signers[9].address, false);
    await removeCeo(ctx);

    await dao.connect(cand).approve(dao.address, units("1"));
    await expectError(gov.connect(cand).applyForCeo(), "NotVerified");
    await expectError(record(ctx, verifier, cand), "OnlyVerifier");
    await expectError(whitelist.connect(deployer).setVerifier(verifier.address, true), "OnlyCeo");

    await carry(ctx, verifier.address, true, [1, 2, 3]);
    const rc = await (await vote(ctx, 4, verifier.address, true)).wait();
    const set = eventsOf(whitelist, rc, "VerifierSet");
    expect(set.length).to.equal(1);
    expect(set[0].args.allowed).to.equal(true);
    expect(eventsOf(gov, rc, "VacancyVerifierVoted")[0].args.votes.toNumber()).to.equal(4);
    expect(await whitelist.isVerifier(verifier.address)).to.equal(true);

    await record(ctx, verifier, cand, ROLE_CEO);
    await elect(ctx, cand, voter);
    // the vacancy appointment lapsed with its term, like every appointment
    expect(await whitelist.isVerifier(verifier.address)).to.equal(false);
  });

  it("reverts while an E-CEO is in office, also before and after a vacancy", async function () {
    const ctx = await setup();
    const { whitelist, verifier, cand, voter } = ctx;
    for (const allowed of [true, false]) {
      await expectError(vote(ctx, 1, verifier.address, allowed), "CeoSeatNotEmpty");
    }
    await removeCeo(ctx);
    await carry(ctx, verifier.address, true);
    await record(ctx, verifier, cand);
    await elect(ctx, cand, voter);
    for (const allowed of [true, false]) {
      await expectError(vote(ctx, 1, verifier.address, allowed), "CeoSeatNotEmpty");
    }
    expect(await whitelist.isVerifier(verifier.address)).to.equal(false);
  });

  // PoC END-4
  it("a verifier left by the removed E-CEO can be dismissed and its records stop counting", async function () {
    const ctx = await setup();
    const { whitelist, verifier, cand } = ctx;
    await whitelist.setVerifier(verifier.address, true);
    await record(ctx, verifier, cand);
    await removeCeo(ctx);
    expect(await whitelist.isVerified(cand.address, ROLE_CEO)).to.equal(true);

    await carry(ctx, verifier.address, false);
    expect(await whitelist.isVerifier(verifier.address)).to.equal(false);
    expect(await whitelist.isVerified(cand.address, ROLE_CEO)).to.equal(false);
    expect(await whitelist.verifierEpoch(verifier.address)).to.equal(1);
    await expectError(record(ctx, verifier, cand), "OnlyVerifier");
  });

  it("nothing happens below the majority or below the minimum", async function () {
    // majority: 3 of 6 reaches the minimum of 3 but is not more than half
    const ctx = await setup();
    const { gov, whitelist, verifier, other } = ctx;
    await removeCeo(ctx);
    await carry(ctx, verifier.address, true, [1, 2, 3]);
    expect(await whitelist.isVerifier(verifier.address)).to.equal(false);
    await expectError(vote(ctx, 1, verifier.address, true), "EndorserAlreadyVoted");
    await expectError(gov.connect(other).voteOnVacancyVerifier(verifier.address, true), "OnlyEndorser");
    await expectError(vote(ctx, 4, ZERO, true), "InvalidAddress");

    // minimum: 4 of 6 is a majority, below a minimum of 5
    const strict = await setup({ ceoRemovalVotes: 5 });
    for (const i of [1, 2, 3, 4, 5]) await strict.gov.connect(strict.signers[i]).voteToRemoveCeo();
    await carry(strict, strict.verifier.address, true);
    expect(await strict.whitelist.isVerifier(strict.verifier.address)).to.equal(false);
    await carry(strict, strict.verifier.address, true, [5]);
    expect(await strict.whitelist.isVerifier(strict.verifier.address)).to.equal(true);
  });

  it("a vote of an Endorser that is below its bar does not count", async function () {
    const ctx = await setup();
    const { dao, gov, whitelist, signers, deployer, verifier } = ctx;
    await removeCeo(ctx);
    await carry(ctx, verifier.address, true, [1, 2, 3]);
    await sellBelowBar(dao, gov, signers[1], deployer, units("2"));
    await carry(ctx, verifier.address, true, [4]); // 3 counted of 5 eligible: passes on the majority of the eligible
    expect(await whitelist.isVerifier(verifier.address)).to.equal(true);
  });

  it("votes of an earlier vacancy do not count in a later one", async function () {
    const ctx = await setup();
    const { gov, whitelist, verifier, cand, voter, other } = ctx;
    await removeCeo(ctx);
    await carry(ctx, other.address, true, [1, 2, 3]); // one short
    await carry(ctx, verifier.address, true);
    await record(ctx, verifier, cand);
    await elect(ctx, cand, voter);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await now()) + 1);
    await removeCeo(ctx);

    expect((await gov.vacancyVerifierVotesCounted(other.address, true)).toNumber()).to.equal(0);
    expect(await gov.vacancyVerifierVoted(other.address, true, ctx.signers[1].address)).to.equal(false);
    await carry(ctx, other.address, true, [4]);
    expect(await whitelist.isVerifier(other.address)).to.equal(false);
    await carry(ctx, other.address, true, [1, 2, 3]); // the earlier voters may vote again
    expect(await whitelist.isVerifier(other.address)).to.equal(true);
  });

  it("carrying out a decision on a verifier clears the votes on it, so one later vote cannot undo it", async function () {
    const ctx = await setup();
    const { gov, whitelist, verifier } = ctx;
    await removeCeo(ctx);
    await carry(ctx, verifier.address, true);
    await carry(ctx, verifier.address, false);
    expect((await gov.vacancyVerifierVotesCounted(verifier.address, true)).toNumber()).to.equal(0);
    await carry(ctx, verifier.address, true, [5]);
    expect(await whitelist.isVerifier(verifier.address)).to.equal(false);
  });

  it("only the GovernanceManager may use the vacancy path, and only while the seat is empty", async function () {
    const ctx = await setup();
    const { gov, whitelist, signers, verifier } = ctx;
    await expectError(whitelist.setVerifierInVacancy(verifier.address, true), "OnlyGovernance");

    await ethers.provider.send("hardhat_impersonateAccount", [gov.address]);
    await ethers.provider.send("hardhat_setBalance", [gov.address, "0x56BC75E2D63100000"]);
    const asGov = whitelist.connect(await ethers.getSigner(gov.address));
    await expectError(asGov.setVerifierInVacancy(verifier.address, true), "CeoSeatNotEmpty");
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [gov.address]);

    await removeCeo(ctx);
    await expectError(whitelist.connect(signers[1]).setVerifierInVacancy(verifier.address, true), "OnlyGovernance");
  });
});
