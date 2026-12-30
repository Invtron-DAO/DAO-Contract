const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const ZERO = ethers.constants.AddressZero;
const DAY = 86400;
const WEEK = 7 * DAY;
const PAUSE = 30 * DAY;
// The mainnet figures: 26 first Endorsers, 14 votes to open an E-CEO election, 10 to remove an E-CEO.
const MAINNET = { endorserCount: 26, settings: { endorserVotesForCeoPass: 14, ceoRemovalVotes: 10 } };

const nextSeatAt = async (gov) => (await gov.nextSeatAt()).toNumber();
const eligible = async (gov) => (await gov.eligibleEndorserCount()).toNumber();

/// A new price, so that a seat can be taken after days or weeks of travel.
async function freshPrice({ mockFeed }) {
  await (await mockFeed.pushRound(1000n * 10n ** 8n, (await f.now()) - 3600)).wait();
}

/// `n` wallets ready to take a seat: approved, holding 11 INV (the bar is 10), registered and backed.
async function candidates(ctx, n, tag, { roles = f.ROLE_ENDORSER, approver = ctx.deployer } = {}) {
  const list = await f.makeVoters(ctx, n, "11", tag);
  const backers = await f.makeVoters(ctx, n, "1", `${tag}-backer`);
  await freshPrice(ctx);
  for (const [i, c] of list.entries()) {
    await ctx.whitelist.connect(approver).recordVerification(c.address, roles, (await f.now()) + f.YEAR, f.makeCommitment(c.address));
    await ctx.dao.connect(c).approve(ctx.dao.address, E18);
    await ctx.gov.connect(c).registerEndorserCandidate();
    await ctx.dao.connect(backers[i]).voteForEndorser(c.address);
  }
  return list;
}

/// Seat `c`; returns the time of the seating.
async function seat(ctx, c) {
  await freshPrice(ctx);
  const rc = await (await ctx.gov.challengeEndorser(c.address)).wait();
  expect(await ctx.gov.isEndorser(c.address)).to.equal(true);
  return (await ethers.provider.getBlock(rc.blockNumber)).timestamp;
}

async function refused(ctx, c) {
  await freshPrice(ctx);
  await f.expectError(ctx.gov.challengeEndorser(c.address), "NewEndorserLimit");
  expect(await ctx.gov.isEndorser(c.address)).to.equal(false);
}

/// Try to seat `c` in a block of exactly the second `at`.
async function challengeAt(ctx, c, at) {
  await ethers.provider.send("evm_setNextBlockTimestamp", [at]);
  // With a gas limit the call is really sent in that block, also when it is refused.
  const tx = await ctx.gov.challengeEndorser(c.address, { gasLimit: 3000000 });
  await tx.wait();
}

/// Refused one second before `at`, seated at the second `at`.
async function seatedExactlyAt(ctx, c, at) {
  await f.timeTo(at - 100);
  await freshPrice(ctx);
  await f.expectError(challengeAt(ctx, c, at - 1), "NewEndorserLimit");
  expect(await f.now()).to.equal(at - 1);
  await challengeAt(ctx, c, at);
  expect(await f.now()).to.equal(at);
  expect(await ctx.gov.isEndorser(c.address)).to.equal(true);
}

/// Endorsers vote until the E-CEO is removed; returns the time of the removal.
async function removeCeo({ gov, signers, extraEndorsers }) {
  for (const e of signers.concat(extraEndorsers).slice(1)) {
    if (!(await gov.isEligibleEndorser(e.address))) continue;
    await gov.connect(e).voteToRemoveCeo();
    if ((await gov.currentCeo()) === ZERO) return f.now();
  }
  throw new Error("the E-CEO was not removed");
}

/// `count` eligible Endorsers cast the vote `vote`.
async function endorsersDo({ gov, signers, extraEndorsers }, count, vote) {
  let done = 0;
  for (const e of signers.concat(extraEndorsers).slice(1)) {
    if (done === count) return;
    if (!(await gov.isEligibleEndorser(e.address))) continue;
    await vote(e);
    done++;
  }
  expect(done).to.equal(count);
}

/// The last `n` of the first Endorsers give up their seats.
async function leave({ gov, signers, extraEndorsers }, endorserCount, n) {
  const board = signers.concat(extraEndorsers).slice(0, endorserCount);
  let left = 0;
  for (let i = board.length - 1; i >= 0 && left < n; i--) {
    if (!(await gov.isEndorser(board[i].address))) continue;
    await gov.connect(board[i]).renounceEndorserShip();
    left++;
  }
  expect(left).to.equal(n);
}

/// A wallet with the INV an E-CEO needs, approved for the role by `approver`.
async function newApplicant(ctx, tag, approver) {
  const [a] = await f.makeVoters(ctx, 1, "100", tag);
  await ctx.whitelist.connect(approver).recordVerification(a.address, f.ROLE_CEO, (await f.now()) + f.YEAR, f.makeCommitment(a.address));
  return a;
}

/// Apply, be opened by the Endorsers, win the holder vote. The winner then waits 15 days to take office.
async function elect(ctx, applicant, tag) {
  const { dao, gov } = ctx;
  await dao.connect(applicant).approve(dao.address, E18);
  await gov.connect(applicant).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  await f.endorseCeo(ctx, id);
  const [voter] = await f.makeVoters(ctx, 1, "10", `${tag}-holder`);
  await gov.connect(voter).voteOnCeoByUser(id, true, voter.address);
  await f.increaseTime(3 * DAY);
  await gov.finalizeCeoVote(id);
  expect(await gov.electedCeo()).to.equal(applicant.address);
}

async function takeOffice({ gov }, applicant) {
  await f.increaseTime(15 * DAY);
  await gov.activateElectedCeo();
  expect(await gov.currentCeo()).to.equal(applicant.address);
}

/// While the seat is empty the Endorsers appoint a verifier, who can approve a successor.
async function vacancyVerifier(ctx, tag, votes) {
  const [v] = await f.makeVoters(ctx, 1, "0", tag);
  await endorsersDo(ctx, votes, (e) => ctx.gov.connect(e).voteOnVacancyVerifier(v.address, true));
  expect(await ctx.whitelist.isVerifier(v.address)).to.equal(true);
  return v;
}

describe("RV09 PAUSE: no new Endorsers for 30 days after the Endorsers removed an E-CEO", function () {
  this.timeout(600000);

  it("refuses the next candidate on an empty seat until exactly 30 days are over, and nextSeatAt() names that second", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov } = ctx;
    const [c] = await candidates(ctx, 1, "pause-exact");
    expect((await gov.REMOVAL_SEAT_PAUSE()).toNumber()).to.equal(PAUSE);
    const removedAt = await removeCeo(ctx);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, c);
    await f.timeTo(removedAt + 29 * DAY + 3600);
    await refused(ctx, c);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await seatedExactlyAt(ctx, c, removedAt + PAUSE);
  });

  it("refuses a challenger against a member of a full board, who keeps the seat until the pause is over", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 50 });
    const { gov, dao } = ctx;
    const [c] = await candidates(ctx, 1, "pause-full");
    const removedAt = await removeCeo(ctx);
    const board = await gov.activeEndorserList();
    expect(board.length).to.equal(50);
    await refused(ctx, c);
    expect(await gov.activeEndorserList()).to.deep.equal(board);
    expect(await eligible(gov)).to.equal(50);

    await seatedExactlyAt(ctx, c, removedAt + PAUSE);
    const after = await gov.activeEndorserList();
    expect(after.length).to.equal(50);
    const out = board.filter((a) => !after.includes(a));
    expect(out.length).to.equal(1);
    expect(await gov.isEndorser(out[0])).to.equal(false);
    expect((await dao.governanceLock(out[0])).toString()).to.equal("0");
  });

  it("a refused attempt changes nothing and uses up none of the 3 places of the week", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov, dao } = ctx;
    const list = await candidates(ctx, 4, "pause-nothing");
    const removedAt = await removeCeo(ctx);
    const state = async () => {
      const out = [await gov.activeEndorserList(), await nextSeatAt(gov)];
      for (const c of list) {
        const cand = await gov.endorserCandidates(c.address);
        out.push([
          cand.registered,
          cand.active,
          (await gov.endorserBarInv(c.address)).toString(),
          (await dao.balanceOf(c.address)).toString(),
          (await dao.governanceLock(c.address)).toString(),
          (await dao.supportLockedUntil(c.address)).toString(),
          (await dao.endorserSupport(c.address)).toString(),
        ]);
      }
      return out;
    };
    const before = await state();
    await freshPrice(ctx);
    for (const c of list) {
      // sent for real, so a change that was not rolled back would show
      await f.expectError(gov.challengeEndorser(c.address, { gasLimit: 3000000 }).then((t) => t.wait()), "NewEndorserLimit");
    }
    expect(await state()).to.deep.equal(before);

    // after the pause the weekly limit is as before: three at once, the fourth 7 days after the first
    await f.timeTo(removedAt + PAUSE);
    const first = await seat(ctx, list[0]);
    await seat(ctx, list[1]);
    await seat(ctx, list[2]);
    expect(await nextSeatAt(gov)).to.equal(first + WEEK);
    await refused(ctx, list[3]);
    await seatedExactlyAt(ctx, list[3], first + WEEK);
  });

  it("goes on when a successor takes office, who can end the removed E-CEO's approvals before it is over", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov, whitelist } = ctx;
    // the removed E-CEO approves people itself and through a verifier it appointed
    const [verifier] = await f.makeVoters(ctx, 1, "0", "pause-old-verifier");
    await whitelist.setVerifier(verifier.address, true);
    const [own] = await candidates(ctx, 1, "pause-own");
    const [byVerifier] = await candidates(ctx, 1, "pause-by-verifier", { approver: verifier });
    const [ceoRole] = await candidates(ctx, 1, "pause-ceo-role", { roles: f.ROLE_ALL });
    const [kept] = await candidates(ctx, 1, "pause-kept");
    const hostile = [own, byVerifier, ceoRole];

    const removedAt = await removeCeo(ctx);
    for (const c of hostile) expect(await whitelist.isVerified(c.address, f.ROLE_ENDORSER)).to.equal(true);

    const approver = await vacancyVerifier(ctx, "pause-vacancy", 4);
    const successor = await newApplicant(ctx, "pause-successor", approver);
    await elect(ctx, successor, "pause-successor");
    await refused(ctx, own);
    await takeOffice(ctx, successor);
    expect(await f.now()).to.be.lessThan(removedAt + PAUSE);
    expect(await whitelist.isVerified(own.address, f.ROLE_ENDORSER)).to.equal(true);
    for (const c of hostile) await refused(ctx, c);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);

    // recorded by the removed E-CEO itself: ends at once
    await whitelist.connect(successor).revokeVerification(own.address);
    expect(await whitelist.isVerified(own.address, f.ROLE_ENDORSER)).to.equal(false);
    // recorded by its verifier: ends with the dismissal of the verifier
    await whitelist.connect(successor).setVerifier(verifier.address, false);
    expect(await whitelist.isVerified(byVerifier.address, f.ROLE_ENDORSER)).to.equal(false);
    // includes the E-CEO role: ends after 72 hours
    await whitelist.connect(successor).revokeVerification(ceoRole.address);
    const endsAt = (await whitelist.pendingRevocation(ceoRole.address)).toNumber();
    expect(endsAt).to.equal((await f.now()) + 3 * DAY);
    expect(await whitelist.isVerified(ceoRole.address, f.ROLE_ENDORSER)).to.equal(true);
    await f.timeTo(endsAt);
    expect(await whitelist.isVerified(ceoRole.address, f.ROLE_ENDORSER)).to.equal(false);
    expect(endsAt).to.be.lessThan(removedAt + PAUSE);

    await f.timeTo(removedAt + PAUSE);
    await freshPrice(ctx);
    for (const c of hostile) await f.expectError(gov.challengeEndorser(c.address), "EndorserNotEligible");
    // an approval nobody ended still counts
    await seat(ctx, kept);
  });

  it("pauses nothing without a removal: before the first one, in a handover, or when an elected successor is voided", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov, deployer } = ctx;
    const list = await candidates(ctx, 3, "pause-none");
    const open = async () => expect(await nextSeatAt(gov)).to.be.at.most(await f.now());

    // removal votes that are not enough (3 of 6) pause nothing
    await endorsersDo(ctx, 3, (e) => gov.connect(e).voteToRemoveCeo());
    expect(await gov.currentCeo()).to.equal(deployer.address);
    await open();
    await seat(ctx, list[0]);

    const voided = await newApplicant(ctx, "pause-voided", deployer);
    await elect(ctx, voided, "pause-voided");
    await endorsersDo(ctx, 4, (e) => gov.connect(e).voteToVoidElectedCeo());
    expect(await gov.electedCeo()).to.equal(ZERO);
    await open();
    await seat(ctx, list[1]);

    const next = await newApplicant(ctx, "pause-next", deployer);
    await elect(ctx, next, "pause-next");
    await open();
    await takeOffice(ctx, next);
    await open();
    await seat(ctx, list[2]);
  });

  it("with the mainnet figures applies with 14 eligible Endorsers, not with 13, and again once there are 14", async function () {
    const ctx = await f.deployDaoFixture(MAINNET);
    const { gov } = ctx;
    const [a, b] = await candidates(ctx, 2, "pause-small");
    const removedAt = await removeCeo(ctx);

    await leave(ctx, 26, 12);
    expect(await eligible(gov)).to.equal(14);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, a);

    await leave(ctx, 26, 1);
    expect(await eligible(gov)).to.equal(13);
    expect(await nextSeatAt(gov)).to.be.at.most(await f.now());
    await seat(ctx, a);

    expect(await eligible(gov)).to.equal(14);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, b);
  });

  it("counts the Endorsers that are eligible, not the seats: one below its bar does not count", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6, settings: { endorserVotesForCeoPass: 6 } });
    const { gov, dao, signers, deployer } = ctx;
    const [c] = await candidates(ctx, 1, "pause-bar");
    const removedAt = await removeCeo(ctx);
    await f.sellBelowBar(dao, gov, signers[5], deployer, E18.mul(2));
    expect((await gov.activeEndorserList()).length).to.equal(6);
    expect(await eligible(gov)).to.equal(5);
    expect(await nextSeatAt(gov)).to.be.at.most(await f.now());
    await dao.transfer(signers[5].address, E18.mul(2));
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, c);
    await f.sellBelowBar(dao, gov, signers[5], deployer, E18.mul(2));
    await seat(ctx, c);
  });

  it("counts the eligible Endorsers before the board changes: on a full board with exactly 14, no member loses its seat", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 50, settings: MAINNET.settings });
    const { gov, dao, signers, extraEndorsers, deployer } = ctx;
    const [c] = await candidates(ctx, 1, "pause-full-14");
    // the E-CEO and 13 others stay eligible, 36 seated Endorsers fall below their bar
    for (const w of signers.concat(extraEndorsers).slice(14)) await f.sellBelowBar(dao, gov, w, deployer, E18.mul(11));
    const removedAt = await removeCeo(ctx);
    expect(await eligible(gov)).to.equal(14);
    const board = await gov.activeEndorserList();
    expect(board.length).to.equal(50);

    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, c);
    expect(await gov.activeEndorserList()).to.deep.equal(board);
  });

  it("does not apply while the price feed is dead, and applies again once a price can be read", async function () {
    const ctx = await f.deployDaoFixture(MAINNET);
    const { gov, dao, mockFeed } = ctx;
    const list = await candidates(ctx, 5, "pause-dead");
    const removedAt = await removeCeo(ctx);
    await refused(ctx, list[0]);

    await f.increaseTime(DAY + 2 * 3600);
    await f.expectError(dao.getLatestUsdPrice(), "OracleStale");
    expect(await eligible(gov)).to.equal(26);
    expect(await nextSeatAt(gov)).to.be.at.most(await f.now());
    // the board may need these members to vote for a new feed; the weekly limit still holds
    const first = await f.now();
    for (const c of list.slice(0, 3)) await gov.challengeEndorser(c.address);
    for (const c of list.slice(0, 3)) expect(await gov.isEndorser(c.address)).to.equal(true);
    expect(await nextSeatAt(gov)).to.be.within(first + WEEK, first + WEEK + 60);
    await f.expectError(gov.challengeEndorser(list[3].address), "NewEndorserLimit");

    // a week later the seats of the week are free again: still open without a price, closed with one
    await f.timeTo(first + WEEK + 60);
    expect(await nextSeatAt(gov)).to.be.at.most(await f.now());
    await mockFeed.pushRound(1000n * 10n ** 8n, (await f.now()) - 3600);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, list[3]);
    await seatedExactlyAt(ctx, list[3], removedAt + PAUSE);
  });

  it("cannot be skipped by sending so little gas that reading the price fails", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov } = ctx;
    const [c] = await candidates(ctx, 1, "pause-gas");
    await removeCeo(ctx);
    await freshPrice(ctx);
    const needed = 1000000;
    for (let gas = 60000; gas <= needed; gas += 10000) {
      const tx = await gov.challengeEndorser(c.address, { gasLimit: gas }).catch(() => null);
      if (tx) await tx.wait().catch(() => null);
      expect(await gov.isEndorser(c.address), `seated with a gas limit of ${gas}`).to.equal(false);
    }
  });

  it("keeps the weekly limit of 3 while a small board is exempt from the pause", async function () {
    const ctx = await f.deployDaoFixture(MAINNET);
    const { gov } = ctx;
    const list = await candidates(ctx, 5, "pause-week");
    const removedAt = await removeCeo(ctx);
    await leave(ctx, 26, 16); // 10 eligible

    const first = await seat(ctx, list[0]);
    await seat(ctx, list[1]);
    await seat(ctx, list[2]);
    expect(await eligible(gov)).to.equal(13); // still exempt from the pause
    expect(await nextSeatAt(gov)).to.equal(first + WEEK);
    await refused(ctx, list[3]);
    await seatedExactlyAt(ctx, list[3], first + WEEK);

    expect(await eligible(gov)).to.equal(14); // the pause is back
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
    await refused(ctx, list[4]);
    await seatedExactlyAt(ctx, list[4], removedAt + PAUSE);
  });

  it("the weekly limit counts when it ends later than the pause", async function () {
    const ctx = await f.deployDaoFixture(MAINNET);
    const { gov } = ctx;
    const list = await candidates(ctx, 4, "pause-later");
    const removedAt = await removeCeo(ctx);
    await leave(ctx, 26, 15); // 11 eligible

    // three seats shortly before the pause would end
    await f.timeTo(removedAt + 29 * DAY);
    const first = await seat(ctx, list[0]);
    await seat(ctx, list[1]);
    await seat(ctx, list[2]);
    expect(await eligible(gov)).to.equal(14);
    expect(await nextSeatAt(gov)).to.equal(first + WEEK);
    await f.timeTo(removedAt + PAUSE);
    await refused(ctx, list[3]);
    await seatedExactlyAt(ctx, list[3], first + WEEK);
  });

  it("is counted from the latest removal, also one carried out with enactCeoRemoval", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { gov, signers } = ctx;
    const list = await candidates(ctx, 2, "pause-twice");
    const first = await removeCeo(ctx);
    const approver = await vacancyVerifier(ctx, "pause-twice-vacancy", 4);
    const successor = await newApplicant(ctx, "pause-twice-successor", approver);
    await elect(ctx, successor, "pause-twice");
    await takeOffice(ctx, successor);

    // 3 votes of 6 are not enough; after one Endorser leaves, 3 of 5 are
    await endorsersDo(ctx, 3, (e) => gov.connect(e).voteToRemoveCeo());
    await gov.connect(signers[5]).renounceEndorserShip();
    await gov.enactCeoRemoval();
    expect(await gov.currentCeo()).to.equal(ZERO);
    const second = await f.now();
    expect(second).to.be.lessThan(first + PAUSE);

    await freshPrice(ctx);
    expect(await nextSeatAt(gov)).to.equal(second + PAUSE);
    await f.timeTo(first + PAUSE);
    await refused(ctx, list[0]);
    await seatedExactlyAt(ctx, list[0], second + PAUSE);

    // a removal long after the pause is over starts a new one
    const approver2 = await vacancyVerifier(ctx, "pause-third-vacancy", 4); // 6 eligible again
    const another = await newApplicant(ctx, "pause-third-successor", approver2);
    await freshPrice(ctx);
    await elect(ctx, another, "pause-third");
    await takeOffice(ctx, another);
    const third = await removeCeo(ctx);
    await freshPrice(ctx);
    expect(await nextSeatAt(gov)).to.equal(third + PAUSE);
    await refused(ctx, list[1]);
  });

  it("leaves every seated Endorser its seat and all its votes", async function () {
    const ctx = await f.deployDaoFixture({ endorserCount: 6 });
    const { dao, gov, fundingMgr, signers } = ctx;
    const board = await gov.activeEndorserList();
    const removedAt = await removeCeo(ctx);
    expect(await gov.activeEndorserList()).to.deep.equal(board);
    for (const a of board) expect(await gov.isEligibleEndorser(a)).to.equal(true);

    const approver = await vacancyVerifier(ctx, "pause-votes-vacancy", 4);

    // a new price feed: proposed by the Endorsers, then cancelled by them
    const feed = await (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, 1000n * 10n ** 8n);
    await feed.pushRound(1000n * 10n ** 8n, (await f.now()) - 3600);
    await endorsersDo(ctx, 4, (e) => gov.connect(e).voteToProposeFeed(feed.address));
    expect(await dao.pendingFeed()).to.equal(feed.address);
    await endorsersDo(ctx, 4, (e) => gov.connect(e).cancelPriceFeed());
    expect(await dao.pendingFeed()).to.equal(ZERO);

    // a funding request
    await freshPrice(ctx);
    const request = await f.openFundingRequest(ctx);
    expect(await fundingMgr.fundingStatus(request)).to.equal(1);

    // an E-CEO election, voided again, and an Endorser leaving
    const successor = await newApplicant(ctx, "pause-votes-successor", approver);
    await elect(ctx, successor, "pause-votes");
    await endorsersDo(ctx, 4, (e) => gov.connect(e).voteToVoidElectedCeo());
    expect(await gov.electedCeo()).to.equal(ZERO);
    await gov.connect(signers[5]).renounceEndorserShip();
    expect(await gov.isEndorser(signers[5].address)).to.equal(false);

    expect(await f.now()).to.be.lessThan(removedAt + PAUSE);
    await freshPrice(ctx);
    expect(await nextSeatAt(gov)).to.equal(removedAt + PAUSE);
  });
});
