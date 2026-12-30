const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture, makeVoters, endorseCeo, expectError, eventsOf, sellBelowBar, increaseTime, timeTo, now,
  makeCommitment, ROLE_ALL, ROLE_CEO, ROLE_ENDORSER, ROLE_FOUNDER, YEAR,
} = require("./fixtures");

const units = (v) => ethers.utils.parseUnits(v, 18);
const HOUR = 3600;
const DAY = 24 * HOUR;

// Six Endorsers (deployer = E-CEO, and signers 1..5): 4 votes are a majority.
// `cand` is recorded for the E-CEO role by the appointed verifier.
async function setup(roles = ROLE_CEO, settings = {}) {
  const ctx = await deployDaoFixture({ endorserCount: 6, settings });
  const [verifier, cand, voter, verifier2] = await makeVoters(ctx, 4, "100", "m4");
  await ctx.whitelist.setVerifier(verifier.address, true);
  const all = { ...ctx, verifier, cand, voter, verifier2 };
  await record(all, verifier, cand, roles);
  return all;
}

const record = async (ctx, by, wallet, roles = ROLE_CEO, expiresAt) =>
  ctx.whitelist.connect(by).recordVerification(
    wallet.address, roles, expiresAt ?? (await now()) + YEAR, makeCommitment(wallet.address)
  );

const cancel = (ctx, i, wallet = ctx.cand) => ctx.gov.connect(ctx.signers[i]).voteToCancelRevocation(wallet.address);
const revoke = async (ctx, wallet = ctx.cand) => (await ctx.whitelist.revokeVerification(wallet.address)).wait();
const pending = async (ctx, wallet = ctx.cand) => (await ctx.whitelist.pendingRevocation(wallet.address)).toNumber();
const isCeoRole = (ctx, wallet = ctx.cand) => ctx.whitelist.isVerified(wallet.address, ROLE_CEO);

async function apply(ctx) {
  const { dao, gov, cand } = ctx;
  await dao.connect(cand).approve(dao.address, units("1"));
  await gov.connect(cand).applyForCeo();
  return (await gov.nextCeoApplicationId()).toNumber() - 1;
}

async function removeCeo(ctx) {
  for (const i of [1, 2, 3, 4]) await ctx.gov.connect(ctx.signers[i]).voteToRemoveCeo();
}

describe("RV09 M4: the E-CEO cannot quickly end another wallet's E-CEO record", function () {
  this.timeout(600000);

  // PoC CEO-2 / ECO-7
  it("a revocation is only scheduled: the challenger applies within 72 hours and the election proceeds", async function () {
    const ctx = await setup();
    const { gov, whitelist, cand, voter, deployer } = ctx;
    const expiry = (await whitelist.verificationExpiry(cand.address, ROLE_CEO)).toNumber();
    const rc = await revoke(ctx);
    const at = (await now()) + 72 * HOUR;
    const [ev] = eventsOf(whitelist, rc, "VerificationRevocationScheduled");
    expect(ev.args.wallet).to.equal(cand.address);
    expect(ev.args.by).to.equal(deployer.address);
    expect(ev.args.effectiveAt.toNumber()).to.equal(at);
    expect(eventsOf(whitelist, rc, "VerificationRevoked").length).to.equal(0);
    expect(await pending(ctx)).to.equal(at);
    expect(await isCeoRole(ctx)).to.equal(true);
    expect((await whitelist.verificationExpiry(cand.address, ROLE_CEO)).toNumber()).to.equal(expiry);

    await timeTo(at - 100);
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, await now());
    const id = await apply(ctx);
    await endorseCeo(ctx, id);
    await gov.connect(voter).voteOnCeoByUser(id, true, voter.address);
    await increaseTime(4 * DAY); // the revocation has taken effect in the meantime
    expect(await isCeoRole(ctx)).to.equal(false);
    await gov.finalizeCeoVote(id);
    await increaseTime(16 * DAY);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(cand.address);
  });

  it("without a cancel the record ends after 72 hours, and can then be deleted and recorded anew", async function () {
    const ctx = await setup(ROLE_CEO | ROLE_FOUNDER);
    const { whitelist, verifier, cand } = ctx;
    await whitelist.connect(cand).setProfile(ethers.utils.id("profile"));
    await revoke(ctx);
    await expectError(whitelist.revokeVerification(cand.address), "RevocationAlreadyPending");
    const at = await pending(ctx);
    await timeTo(at - 2);
    expect(await isCeoRole(ctx)).to.equal(true);
    await timeTo(at);
    expect(await whitelist.isVerified(cand.address, ROLE_CEO | ROLE_FOUNDER)).to.equal(false);
    expect((await whitelist.verificationExpiry(cand.address, ROLE_CEO)).toNumber()).to.equal(0);
    expect(await pending(ctx)).to.equal(0);
    await expectError(apply(ctx), "NotVerified");

    await revoke(ctx); // deletes at once
    expect((await whitelist.getVerification(cand.address)).roles).to.equal(0);
    expect(await whitelist.profileHash(cand.address)).to.equal(ethers.constants.HashZero);
    await record(ctx, verifier, cand);
    expect(await isCeoRole(ctx)).to.equal(true);
  });

  it("a majority of Endorsers cancels, and the E-CEO cannot schedule that wallet again in the term", async function () {
    const ctx = await setup();
    const { gov, whitelist, cand, verifier, voter } = ctx;
    await expectError(cancel(ctx, 1), "NoPendingRevocation");
    await revoke(ctx);
    const at = await pending(ctx);
    for (const i of [1, 2, 3]) await cancel(ctx, i);
    expect(await pending(ctx)).to.equal(at); // half is not a majority
    expect((await gov.revocationCancelVotesCounted(cand.address)).toNumber()).to.equal(3);
    expect(await gov.revocationCancelVoted(cand.address, ctx.signers[1].address)).to.equal(true);
    await expectError(cancel(ctx, 1), "EndorserAlreadyVoted");
    await expectError(gov.connect(voter).voteToCancelRevocation(cand.address), "OnlyEndorser");

    const rc = await (await cancel(ctx, 4)).wait();
    expect(eventsOf(whitelist, rc, "VerificationRevocationCancelled").length).to.equal(1);
    expect(eventsOf(gov, rc, "RevocationCancelVoted")[0].args.votes.toNumber()).to.equal(4);
    expect(await pending(ctx)).to.equal(0);
    expect(await gov.revocationCancelVoted(cand.address, ctx.signers[1].address)).to.equal(false);
    await expectError(whitelist.revokeVerification(cand.address), "RevocationBlocked");
    // nor after a renewal by the verifier, or a record of the E-CEO's own
    await record(ctx, verifier, cand);
    await expectError(whitelist.revokeVerification(cand.address), "RevocationBlocked");
    await record(ctx, ctx.deployer, cand, ROLE_CEO, (await now()) + 2 * YEAR - 100);
    await expectError(whitelist.revokeVerification(cand.address), "RevocationBlocked");
    await increaseTime(10 * DAY);
    expect(await isCeoRole(ctx)).to.equal(true);
  });

  it("a cancel needs a majority only, also when that is less than ceoRemovalVotes", async function () {
    const ctx = await setup(ROLE_CEO, { ceoRemovalVotes: 5 });
    await revoke(ctx);
    for (const i of [1, 2, 3]) await cancel(ctx, i);
    expect(await pending(ctx)).to.not.equal(0);
    await cancel(ctx, 4); // four of six
    expect(await pending(ctx)).to.equal(0);
  });

  it("the successor in a new term may schedule again, and earlier cancel votes do not carry over", async function () {
    const ctx = await setup();
    const { gov, whitelist, cand, voter, verifier2 } = ctx;
    await revoke(ctx);
    for (const i of [1, 2, 3, 4]) await cancel(ctx, i);
    // cand takes office; verifier2's record was made by the old E-CEO
    await record(ctx, ctx.deployer, verifier2);
    const id = await apply(ctx);
    await endorseCeo(ctx, id);
    await gov.connect(voter).voteOnCeoByUser(id, true, voter.address);
    await increaseTime(4 * DAY);
    await gov.finalizeCeoVote(id);
    await increaseTime(16 * DAY);
    await gov.activateElectedCeo();

    // the new E-CEO's revocation of another's record is delayed too; its own is immediate
    await (await whitelist.connect(cand).revokeVerification(verifier2.address)).wait();
    expect(await isCeoRole(ctx, verifier2)).to.equal(true);
    await cancel(ctx, 1, verifier2);
    expect((await gov.revocationCancelVotesCounted(verifier2.address)).toNumber()).to.equal(1);
    await whitelist.connect(cand).revokeVerification(cand.address);
    expect(await isCeoRole(ctx)).to.equal(false);
  });

  it("a vote does not carry to a later revocation of the same wallet, and needs the bar", async function () {
    const ctx = await setup();
    const { dao, gov, signers, deployer, cand, verifier } = ctx;
    await revoke(ctx);
    for (const i of [1, 2, 3]) await cancel(ctx, i);
    await increaseTime(73 * HOUR);
    await expectError(cancel(ctx, 4), "NoPendingRevocation");
    await record(ctx, verifier, cand);
    expect(await isCeoRole(ctx)).to.equal(true);
    await revoke(ctx);
    expect((await gov.revocationCancelVotesCounted(cand.address)).toNumber()).to.equal(0);
    // 3 of the 5 eligible are a majority
    await sellBelowBar(dao, gov, signers[5], deployer, units("2"));
    for (const i of [1, 2, 3]) await cancel(ctx, i);
    expect(await pending(ctx)).to.equal(0);
  });

  it("overwriting cannot drop the role or bring the expiry forward", async function () {
    const ctx = await setup(ROLE_CEO | ROLE_FOUNDER);
    const { whitelist, deployer, cand } = ctx;
    const expiry = (await whitelist.verificationExpiry(cand.address, ROLE_CEO)).toNumber();
    await expectError(record(ctx, deployer, cand, ROLE_FOUNDER, expiry + 10), "CeoRecordProtected");
    await expectError(record(ctx, deployer, cand, ROLE_CEO, expiry - 1), "CeoRecordProtected");
    // the same or a later expiry with the role is fine, and leaves a pending revocation in place
    await revoke(ctx);
    const at = await pending(ctx);
    await record(ctx, deployer, cand, ROLE_CEO, expiry);
    expect(await pending(ctx)).to.equal(at);
    await expectError(record(ctx, deployer, cand, ROLE_FOUNDER, expiry), "CeoRecordProtected");
    await timeTo(at);
    expect(await isCeoRole(ctx)).to.equal(false);
  });

  it("an E-CEO that is also a verifier is delayed for the records it made", async function () {
    const ctx = await setup();
    const { whitelist, deployer, cand, verifier2 } = ctx;
    await whitelist.setVerifier(deployer.address, true);
    await record(ctx, deployer, verifier2);
    await revoke(ctx, verifier2);
    expect(await isCeoRole(ctx, verifier2)).to.equal(true);
    await whitelist.setVerifier(deployer.address, false);
    expect(await isCeoRole(ctx, verifier2)).to.equal(true);
  });

  it("dismissing the verifier leaves the E-CEO role, and only that role", async function () {
    const ctx = await setup(ROLE_ALL);
    const { whitelist, cand, verifier, verifier2 } = ctx;
    await whitelist.setVerifier(verifier2.address, true);
    await whitelist.setVerifier(verifier.address, false);
    expect(await isCeoRole(ctx)).to.equal(true);
    expect(await whitelist.isVerified(cand.address, ROLE_ENDORSER | ROLE_FOUNDER)).to.equal(false);
    await expectError(record(ctx, verifier2, cand), "OnlyRecorder");
    await expectError(whitelist.connect(verifier2).revokeVerification(cand.address), "OnlyRecorder");
    await revoke(ctx); // the E-CEO's way, with the delay
    expect(await pending(ctx)).to.not.equal(0);
    expect(await isCeoRole(ctx)).to.equal(true);
    await apply(ctx);
  });

  it("the Endorsers' dismissal in a vacancy ends the records, also after the E-CEO's dismissal", async function () {
    const ctx = await setup();
    const { gov, whitelist, signers, verifier } = ctx;
    await whitelist.setVerifier(verifier.address, false);
    await removeCeo(ctx);
    for (const i of [1, 2, 3, 4]) await gov.connect(signers[i]).voteOnVacancyVerifier(verifier.address, false);
    expect(await isCeoRole(ctx)).to.equal(false);
  });

  it("a verifier revokes or narrows its own record at once, which drops the pending revocation", async function () {
    const ctx = await setup();
    const { whitelist, cand, verifier } = ctx;
    await revoke(ctx);
    await record(ctx, verifier, cand, ROLE_FOUNDER);
    expect(await pending(ctx)).to.equal(0);
    await increaseTime(73 * HOUR);
    expect(await whitelist.isVerified(cand.address, ROLE_FOUNDER)).to.equal(true);
    await record(ctx, verifier, cand);
    await whitelist.connect(verifier).revokeVerification(cand.address);
    expect(await isCeoRole(ctx)).to.equal(false);
  });

  it("records without the E-CEO role are revoked at once; only the GovernanceManager cancels", async function () {
    const ctx = await setup(ROLE_FOUNDER | ROLE_ENDORSER);
    const { whitelist, cand } = ctx;
    await revoke(ctx);
    expect(await whitelist.isVerified(cand.address, ROLE_FOUNDER)).to.equal(false);
    await expectError(whitelist.cancelRevocation(cand.address), "OnlyGovernance");
  });
});
