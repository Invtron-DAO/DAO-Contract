const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, expectError, makeVoters, timeTo, now, increaseTime, ROLE_ENDORSER } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const inv = (n) => E18.mul(n);
const DAY = 24 * 3600;
const WINDOW = 7 * DAY;
const MIN_USD = E18.mul(10000).toBigInt(); // $10,000 = 10 INV
const PRICE = 1000n * 10n ** 8n; // $1,000 per INV, the fixture's price

/// `n` registered candidates, each holding its own bar (11 INV).
async function candidates(ctx, n, tag) {
  const cands = await makeVoters(ctx, n, "11", tag);
  for (const c of cands) {
    await ctx.verify(c.address, ROLE_ENDORSER);
    await ctx.dao.connect(c).approve(ctx.dao.address, inv(1));
    await ctx.gov.connect(c).registerEndorserCandidate();
  }
  return cands;
}

/// Give each candidate its own supporter holding `wei` INV.
async function back(ctx, cands, wei, tag) {
  const backers = await makeVoters(ctx, cands.length, "0", tag);
  for (let i = 0; i < cands.length; i++) {
    await ctx.dao.transfer(backers[i].address, wei);
    await ctx.dao.connect(backers[i]).voteForEndorser(cands[i].address);
  }
  return backers;
}

/// `n` candidates that have everything a seat needs: verified, registered, funded and $10,000 of support.
async function ready(ctx, n, tag) {
  const cands = await candidates(ctx, n, tag);
  await back(ctx, cands, inv(10), `${tag}-backer`);
  return cands;
}

async function deploy(endorserCount = 26) {
  const ctx = await deployDaoFixture({ endorserCount, settings: { minSeatSupportUsd: MIN_USD } });
  expect((await ctx.gov.activeEndorserList()).length).to.equal(endorserCount);
  return ctx;
}
const fullBoard = () => deploy(50);

const boardSize = async (gov) => (await gov.activeEndorserList()).length;
const nextSeatAt = async (gov) => (await gov.nextSeatAt()).toNumber();
const setNextTime = (ts) => ethers.provider.send("evm_setNextBlockTimestamp", [ts]);

/// A seat needs a live price or a recent one (RV09 SEATAGE): publish one at the present time.
const freshPrice = async (ctx) => ctx.mockFeed.pushRound(PRICE, await now());

/// Try to seat `c` in a block stamped exactly `ts`. The fixed gas limit makes a refused attempt a real transaction too.
async function challengeAt(gov, c, ts) {
  await setNextTime(ts);
  return gov.challengeEndorser(c.address, { gasLimit: 5000000 });
}

/// Seat `c` and return the time of the seating.
async function seat(gov, c) {
  await gov.challengeEndorser(c.address);
  return now();
}

async function refusedForNow(gov, c) {
  await expectError(gov.challengeEndorser(c.address), "NewEndorserLimit");
  expect(await gov.isEndorser(c.address)).to.equal(false);
}

/// Initial Endorsers (not the deployer, who has the INV the tests hand out) that are still on the board.
async function seatedSigners({ gov, signers }, n) {
  const list = await gov.activeEndorserList();
  return signers.slice(1).filter((s) => list.includes(s.address)).slice(0, n);
}

describe("RV09 H3: a seat needs the minimum support", function () {
  this.timeout(600000);

  it("1 wei, or anything under the minimum, does not displace a member with no support", async function () {
    const ctx = await fullBoard();
    const { gov } = ctx;
    const [dust, short, enough] = await candidates(ctx, 3, "h3-min");
    await back(ctx, [dust], 1, "h3-min-dust");
    await back(ctx, [short], inv(10).sub(1), "h3-min-short");
    await back(ctx, [enough], inv(10), "h3-min-enough");
    await expectError(gov.challengeEndorser(dust.address), "NotEnoughVotes");
    await expectError(gov.challengeEndorser(short.address), "NotEnoughVotes");
    await gov.challengeEndorser(enough.address);
    expect(await gov.isEndorser(enough.address)).to.equal(true);
    expect(await boardSize(gov)).to.equal(50);
  });

  it("above the minimum is not enough: the challenger must also beat the weakest member", async function () {
    const ctx = await fullBoard();
    const { gov, signers, extraEndorsers } = ctx;
    const board = signers.concat(extraEndorsers);
    await back(ctx, board, inv(12), "h3-weak-board");
    const [tie, above] = await candidates(ctx, 2, "h3-weak");
    await back(ctx, [tie], inv(12), "h3-weak-tie");
    await back(ctx, [above], inv(12).add(1), "h3-weak-above");
    await expectError(gov.challengeEndorser(tie.address), "NotEnoughVotes");
    await gov.challengeEndorser(above.address);
    expect(await gov.isEndorser(above.address)).to.equal(true);
  });
});

describe("RV09 H3: at most 3 new Endorsers are seated in any 7 days", function () {
  this.timeout(600000);

  it("the initial Endorsers use no place: 3 take empty seats right after the deployment, a 4th does not", async function () {
    const ctx = await deploy(26);
    const { gov } = ctx;
    expect((await gov.MAX_NEW_ENDORSERS()).toNumber()).to.equal(3);
    expect((await gov.NEW_ENDORSER_WINDOW()).toNumber()).to.equal(WINDOW);
    expect(await nextSeatAt(gov)).to.be.below(await now());
    const c = await ready(ctx, 4, "h3-first");
    const first = await seat(gov, c[0]);
    expect(await nextSeatAt(gov)).to.be.below(first);
    const second = await seat(gov, c[1]);
    expect(await nextSeatAt(gov)).to.be.below(second);
    await seat(gov, c[2]);
    expect(await nextSeatAt(gov)).to.equal(first + WINDOW);
    await refusedForNow(gov, c[3]);
    expect(await boardSize(gov)).to.equal(29); // 21 seats are still empty
  });

  it("empty seats first, then displacements: both use the same 3 places", async function () {
    const ctx = await deploy(48);
    const { gov } = ctx;
    const c = await ready(ctx, 5, "h3-mix-a");
    await seat(gov, c[0]); // empty seat
    await seat(gov, c[1]); // empty seat: the board is full now
    const before = await gov.activeEndorserList();
    await seat(gov, c[2]); // takes a member's seat
    const after = await gov.activeEndorserList();
    expect(before.filter((a) => !after.includes(a)).length).to.equal(1);
    await refusedForNow(gov, c[3]); // no fourth, neither against a member ...
    const [leaver] = await seatedSigners(ctx, 1);
    await gov.connect(leaver).renounceEndorserShip();
    await refusedForNow(gov, c[4]); // ... nor on an empty seat
    expect(await boardSize(gov)).to.equal(49);
  });

  it("displacements first, then empty seats: both use the same 3 places", async function () {
    const ctx = await fullBoard();
    const { gov } = ctx;
    const c = await ready(ctx, 5, "h3-mix-b");
    await seat(gov, c[0]); // takes a member's seat
    await seat(gov, c[1]); // takes a member's seat
    for (const s of await seatedSigners(ctx, 2)) await gov.connect(s).renounceEndorserShip();
    await seat(gov, c[2]); // empty seat: the third place
    expect(await boardSize(gov)).to.equal(49);
    await refusedForNow(gov, c[3]); // the other empty seat stays empty
    expect(await boardSize(gov)).to.equal(49);
  });

  it("each of the 3 places is free again exactly 7 days after its seating, not a second earlier", async function () {
    const ctx = await deploy(26);
    const { gov } = ctx;
    const c = await ready(ctx, 10, "h3-second");
    const at = [await seat(gov, c[0])];
    await timeTo(at[0] + DAY);
    await freshPrice(ctx);
    at.push(await seat(gov, c[1]));
    await timeTo(at[0] + 4 * DAY);
    await freshPrice(ctx);
    at.push(await seat(gov, c[2]));

    // The seatings were 1 and 3 days apart, so the places come back one by one: a rolling window, not a weekly reset.
    for (let i = 3; i < 9; i++) {
      const open = at[i - 3] + WINDOW;
      expect(await nextSeatAt(gov)).to.equal(open);
      await timeTo(open - 100);
      await freshPrice(ctx);
      await expectError(challengeAt(gov, c[i], open - 1), "NewEndorserLimit");
      expect(await now()).to.equal(open - 1);
      await (await challengeAt(gov, c[i], open)).wait();
      expect(await now()).to.equal(open);
      expect(await gov.isEndorser(c[i].address)).to.equal(true);
      at.push(open);
    }

    // Places not used do not add up: after a long pause there are 3, not more.
    await timeTo(at[8] + 5 * WINDOW);
    await freshPrice(ctx);
    const later = await ready(ctx, 4, "h3-second-later");
    expect(await nextSeatAt(gov)).to.be.below(await now());
    for (let i = 0; i < 3; i++) await seat(gov, later[i]);
    await refusedForNow(gov, later[3]);
  });

  it("a refused attempt changes nothing and uses up no place", async function () {
    const ctx = await fullBoard();
    const { gov, dao } = ctx;
    const c = await candidates(ctx, 6, "h3-refused");
    await back(ctx, c.slice(0, 3), inv(10), "h3-refused-backer");
    const backers = await back(ctx, c.slice(3), inv(11), "h3-refused-late-backer");
    const at = [await seat(gov, c[0])];
    for (let i = 1; i < 3; i++) {
      await timeTo(at[0] + i * DAY);
      await freshPrice(ctx);
      at.push(await seat(gov, c[i]));
    }

    const snapshot = async () => {
      const list = await gov.activeEndorserList();
      const seats = [];
      for (const a of list) seats.push([a, (await gov.endorserBarInv(a)).toString(), (await dao.governanceLock(a)).toString()]);
      return { seats, next: await nextSeatAt(gov) };
    };
    const before = await snapshot();
    for (const x of [c[3], c[4], c[5], c[3]]) await expectError(challengeAt(gov, x, (await now()) + 10), "NewEndorserLimit");
    expect(await snapshot()).to.deep.equal(before); // every member keeps its seat
    for (let i = 3; i < 6; i++) {
      const who = c[i].address;
      const flags = await gov.endorserCandidates(who);
      expect([flags.registered, flags.active]).to.deep.equal([true, false]);
      expect((await gov.endorserBarInv(who)).toString()).to.equal("0");
      expect((await dao.governanceLock(who)).toString()).to.equal("0");
      expect((await dao.supportLockedUntil(who)).toNumber()).to.equal(0);
      // Its supporter is not locked: it may still vote and send INV.
      await dao.connect(backers[i - 3]).voteForEndorser(who);
      await dao.connect(backers[i - 3]).transfer(ctx.deployer.address, inv(1));
    }

    // The same three candidates get the three places as soon as each is free.
    for (let i = 0; i < 3; i++) {
      await timeTo(at[i] + WINDOW - 100);
      await freshPrice(ctx);
      expect(await nextSeatAt(gov)).to.equal(at[i] + WINDOW);
      await (await challengeAt(gov, c[3 + i], at[i] + WINDOW)).wait();
      expect(await gov.isEndorser(c[3 + i].address)).to.equal(true);
    }
  });

  it("an attempt that fails for another reason says so and uses up no place", async function () {
    const ctx = await deploy(26);
    const { gov, dao, deployer, verify } = ctx;
    const good = await ready(ctx, 4, "h3-why-good");

    const [low, poor] = await candidates(ctx, 2, "h3-why");
    await back(ctx, [low], inv(10).sub(1), "h3-why-low");
    await back(ctx, [poor], inv(10), "h3-why-poor");
    await dao.connect(poor).transfer(deployer.address, inv(5)); // below its own $10,000 bar

    const [lapsed, unregistered] = await makeVoters(ctx, 2, "11", "h3-why-other");
    await verify(lapsed.address, ROLE_ENDORSER, (await now()) + 3600);
    await dao.connect(lapsed).approve(dao.address, inv(1));
    await gov.connect(lapsed).registerEndorserCandidate();
    await back(ctx, [lapsed], inv(10), "h3-why-lapsed");
    await verify(unregistered.address, ROLE_ENDORSER);
    await increaseTime(3601); // the record of `lapsed` has expired
    await freshPrice(ctx);

    const failures = async () => {
      await expectError(gov.challengeEndorser(low.address), "NotEnoughVotes");
      await expectError(gov.challengeEndorser(poor.address), "EndorserNotEligible");
      await expectError(gov.challengeEndorser(lapsed.address), "EndorserNotEligible");
      await expectError(gov.challengeEndorser(unregistered.address), "CandidateNotRegistered");
      // also as real transactions, which would leave a trace if they counted
      await expectError(challengeAt(gov, low, (await now()) + 10), "NotEnoughVotes");
      await expectError(challengeAt(gov, unregistered, (await now()) + 10), "CandidateNotRegistered");
    };

    // While places are free: after all these failures the 3 places are still there.
    await failures();
    for (let i = 0; i < 3; i++) {
      await seat(gov, good[i]);
      await failures();
    }
    expect(await boardSize(gov)).to.equal(29);
    // While all places are taken, the reason reported is still the real one.
    await expectError(gov.challengeEndorser(good[0].address), "CandidateAlreadyActive");
    await refusedForNow(gov, good[3]);
  });

  it("leaving a seat does not give a place back", async function () {
    const ctx = await deploy(26);
    const { gov } = ctx;
    const c = await ready(ctx, 4, "h3-leave");
    const first = await seat(gov, c[0]);
    await seat(gov, c[1]);
    await seat(gov, c[2]);
    for (const w of c.slice(0, 3)) await gov.connect(w).renounceEndorserShip();
    for (const s of await seatedSigners(ctx, 2)) await gov.connect(s).renounceEndorserShip();
    expect(await boardSize(gov)).to.equal(24);
    expect(await nextSeatAt(gov)).to.equal(first + WINDOW);
    await refusedForNow(gov, c[3]);
  });

  it("over months of irregular seatings no 7 days hold more than 3, and none allowed is refused", async function () {
    const ctx = await deploy(44); // 6 empty seats, then members are displaced
    const { gov } = ctx;
    const cands = await ready(ctx, 45, "h3-long");

    // Seconds from one attempt to the next, repeated until every candidate is seated.
    const PAUSES = [
      10, 1, 1, 1, DAY, 6 * DAY - 4, 1, 1, 1, 1, 3 * DAY, 4 * DAY - 2, 2, 5, 2 * DAY, 3 * DAY, 3600, 2 * DAY, 8 * DAY, 60,
      DAY, DAY, DAY, DAY, DAY, DAY, DAY, 1, 20 * DAY, 1, 1, 1, 7 * DAY - 2, 1, 1, 1, 12 * 3600, 6 * DAY,
    ];

    const seatedAt = [];
    let refused = 0;
    let t = await now();
    for (let n = 0; seatedAt.length < cands.length; n++) {
      expect(n).to.be.below(400);
      const pause = PAUSES[n % PAUSES.length];
      t += pause;
      if (pause > 1) {
        await setNextTime(t - 1);
        await ctx.mockFeed.pushRound(PRICE, t - 1, { gasLimit: 1000000 });
      }
      const candidate = cands[seatedAt.length];
      // The rule, counted here from scratch: fewer than 3 seatings in the 7 days that end now.
      const allowed = seatedAt.filter((s) => s > t - WINDOW).length < 3;
      if (allowed) {
        await (await challengeAt(gov, candidate, t)).wait();
        seatedAt.push(t);
      } else {
        await expectError(challengeAt(gov, candidate, t), "NewEndorserLimit");
        refused++;
      }
      expect(await now()).to.equal(t);
      if (seatedAt.length >= 3) expect(await nextSeatAt(gov)).to.equal(seatedAt[seatedAt.length - 3] + WINDOW);
      else expect(await nextSeatAt(gov)).to.be.below(t);

      // Now and then a member leaves, so that later candidates also meet empty seats.
      if (allowed && seatedAt.length % 9 === 0) {
        const [leaver] = await seatedSigners(ctx, 1);
        if (leaver) {
          await setNextTime(++t);
          await gov.connect(leaver).renounceEndorserShip({ gasLimit: 1000000 });
        }
      }
    }
    for (let i = 3; i < seatedAt.length; i++) expect(seatedAt[i] - seatedAt[i - 3]).to.be.at.least(WINDOW);
    expect(refused).to.be.above(15);
    for (const c of cands.slice(-3)) expect(await gov.isEndorser(c.address)).to.equal(true);
  });

  // PoC END-2: the E-CEO fills the board with its own wallets until no removal can pass. With empty seats unlimited it
  // needed one day; now the initial Endorsers have 8 weeks. Votes and support as on mainnet: 10 and $10,000.
  it("the E-CEO's wallets need 8 weeks to block their removal, and until then it can be removed any day", async function () {
    const ctx = await deployDaoFixture({
      endorserCount: 27,
      settings: { minSeatSupportUsd: MIN_USD, ceoRemovalVotes: 10, endorserVotesForCeoPass: 14, endorserVotesForFundingPass: 14 },
    });
    const { gov, signers, extraEndorsers, deployer } = ctx;
    // The deployer is the E-CEO and gives up its seat: 26 initial Endorsers that are not its own.
    await gov.connect(deployer).renounceEndorserShip();
    const honest = signers.slice(1).concat(extraEndorsers);
    expect(await boardSize(gov)).to.equal(26);
    const own = await ready(ctx, 30, "h3-own");

    /// Whether the initial Endorsers that still have a seat can remove the E-CEO now. Their votes are undone after.
    const canRemove = async () => {
      const snap = await ethers.provider.send("evm_snapshot", []);
      for (const h of honest) {
        if ((await gov.currentCeo()) !== deployer.address) break;
        if (await gov.isEndorser(h.address)) await gov.connect(h).voteToRemoveCeo();
      }
      const removed = (await gov.currentCeo()) === ethers.constants.AddressZero;
      await ethers.provider.send("evm_revert", [snap]);
      return removed;
    };

    const start = await now();
    const days = []; // the day of each seating of the E-CEO's wallets
    let lost = null;
    for (let day = 0; lost === null && day <= 100; day++) {
      await timeTo(start + day * DAY);
      await freshPrice(ctx);
      expect(await canRemove(), `day ${day}, before any new seating`).to.equal(true);
      // every place that opens today is taken the second it opens
      while (lost === null && (await nextSeatAt(gov)) < start + (day + 1) * DAY) {
        const open = await nextSeatAt(gov);
        const w = own[days.length];
        const tx = open > (await now()) ? await challengeAt(gov, w, open) : await gov.challengeEndorser(w.address);
        await tx.wait();
        days.push(day);
        if (!(await canRemove())) lost = { seat: days.length, day };
      }
    }

    // 24 empty seats (3 a week), then the first initial Endorser is pushed out: 25 against 25 is not a majority.
    expect(lost).to.deep.equal({ seat: 25, day: 56 });
    expect(days).to.deep.equal([0, 7, 14, 21, 28, 35, 42, 49].flatMap((d) => [d, d, d]).concat(56));
    expect(await boardSize(gov)).to.equal(50);
    let left = 0;
    for (const h of honest) if (await gov.isEndorser(h.address)) left++;
    expect(left).to.equal(25);
  });
});
