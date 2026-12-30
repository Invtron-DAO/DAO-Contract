const { ethers } = require("hardhat");
const { expect } = require("chai");
const {
  deployDaoFixture,
  sellBelowBar,
  expectError,
  fundingDetails,
  makeVoters,
  increaseTime,
  timeTo,
  now,
  ROLE_ENDORSER,
} = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const inv = (n) => E18.mul(n);
const PENDING = 0;
const ACTIVE = 1;

/// A CEO application and a funding request, both waiting for Endorsers, by wallets without a seat.
async function proposals(ctx) {
  const { dao, gov, fundingMgr, verify } = ctx;
  const [candidate, founder] = await makeVoters(ctx, 2, "100", "m12-proposer");
  for (const w of [candidate, founder]) {
    await verify(w.address);
    await dao.connect(w).approve(dao.address, inv(10));
  }
  await gov.connect(candidate).applyForCeo();
  await fundingMgr.connect(founder).createFundingRequest(fundingDetails());
  return { appId: 1, requestId: 0 };
}

/// Each gate seen from one side: how to vote, the status and the recorded count, and the "has voted" view.
const GATES = {
  "E-CEO application": {
    vote: (ctx, p, e) => ctx.gov.connect(e).voteOnCeoByEndorser(p.appId),
    read: async (ctx, p) => ctx.gov.ceoApplications(p.appId),
    voted: (ctx, p, e) => ctx.gov.ceoEndorsersVoted(p.appId, e.address),
  },
  "funding request": {
    vote: (ctx, p, e) => ctx.fundingMgr.connect(e).voteOnFundingByEndorser(p.requestId),
    read: async (ctx, p) => ctx.fundingMgr.fundingRequests(p.requestId),
    voted: (ctx, p, e) => ctx.fundingMgr.fundingEndorsersVoted(p.requestId, e.address),
  },
};

async function state(gate, ctx, p) {
  const r = await gate.read(ctx, p);
  return [r.status, r.endorserVotes.toNumber()];
}

const board = (ctx, n) => ctx.signers.concat(ctx.extraEndorsers).slice(0, n);

/// Register and support `w`, then seat it (it must hold the bar).
async function seat({ dao, gov, verify }, backer, w) {
  await verify(w.address, ROLE_ENDORSER);
  await dao.connect(w).approve(dao.address, inv(10));
  await gov.connect(w).registerEndorserCandidate();
  await dao.connect(backer).voteForEndorser(w.address);
  await gov.challengeEndorser(w.address);
}

for (const [name, gate] of Object.entries(GATES)) {
  describe(`RV09 M12: the Endorser threshold of an ${name}`, function () {
    for (const [eligible, floor, needed] of [
      [26, 14, 14], // 13 is half: not a majority
      [50, 14, 26], // 25 is half
      [20, 14, 14], // a majority (11) below the floor
    ]) {
      it(`with ${eligible} eligible and floor ${floor}, ${needed - 1} votes do not open it and ${needed} do`, async function () {
        const ctx = await deployDaoFixture({
          endorserCount: eligible,
          settings: { endorserVotesForCeoPass: floor, endorserVotesForFundingPass: floor },
        });
        const p = await proposals(ctx);
        const voters = board(ctx, eligible);
        for (let i = 0; i < needed - 1; i++) await gate.vote(ctx, p, voters[i]);
        expect(await state(gate, ctx, p)).to.deep.equal([PENDING, needed - 1]);
        await gate.vote(ctx, p, voters[needed - 1]);
        expect(await state(gate, ctx, p)).to.deep.equal([ACTIVE, needed]);
      });
    }

    it("leaves a seated Endorser below its bar out of the denominator", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 6 });
      const { dao, gov, deployer } = ctx;
      const p = await proposals(ctx);
      const e = board(ctx, 6);
      await sellBelowBar(dao, gov, e[5], deployer, inv(2));
      expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(5);
      await gate.vote(ctx, p, e[1]);
      await gate.vote(ctx, p, e[2]);
      expect(await state(gate, ctx, p)).to.deep.equal([PENDING, 2]);
      await gate.vote(ctx, p, e[3]); // 3 of 5; of 6 seats it would be only half
      expect(await state(gate, ctx, p)).to.deep.equal([ACTIVE, 3]);
    });

    it("does not count a voter that is below its bar when the threshold is checked", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 6 });
      const { dao, gov, deployer } = ctx;
      const p = await proposals(ctx);
      const e = board(ctx, 6);
      for (let i = 1; i <= 3; i++) await gate.vote(ctx, p, e[i]);
      await sellBelowBar(dao, gov, e[1], deployer, inv(2));
      await gate.vote(ctx, p, e[4]); // 3 counted of 5 eligible
      expect(await state(gate, ctx, p)).to.deep.equal([ACTIVE, 3]);
    });

    it("drops the vote of an Endorser that renounced, also after it is seated again", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 6 });
      const { dao, gov } = ctx;
      const p = await proposals(ctx);
      const e = board(ctx, 6);
      for (let i = 1; i <= 3; i++) await gate.vote(ctx, p, e[i]);
      await gov.connect(e[1]).renounceEndorserShip();
      expect(await gate.voted(ctx, p, e[1])).to.equal(false);
      const [backer] = await makeVoters(ctx, 1, "1", "m12-reseat");
      await seat(ctx, backer, e[1]);
      expect(await gate.voted(ctx, p, e[1])).to.equal(false);
      await gate.vote(ctx, p, e[4]); // 3 counted of 6: the old vote would have made it 4
      expect(await state(gate, ctx, p)).to.deep.equal([PENDING, 3]);
      await gate.vote(ctx, p, e[1]); // a new vote counts
      expect(await state(gate, ctx, p)).to.deep.equal([ACTIVE, 4]);
    });

    it("drops the vote of a displaced Endorser", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 50 });
      const { dao, gov } = ctx;
      const p = await proposals(ctx);
      const e = board(ctx, 50);
      const [backer] = await makeVoters(ctx, 1, "1000", "m12-backer");
      const [newcomer] = await makeVoters(ctx, 1, "11", "m12-newcomer");
      for (let i = 0; i < 25; i++) await gate.vote(ctx, p, e[i]);
      await seat(ctx, backer, newcomer); // nobody has support: the first seat (e[0]) goes
      expect(await gov.isEndorser(e[0].address)).to.equal(false);
      expect(await gate.voted(ctx, p, e[0])).to.equal(false);
      await gate.vote(ctx, p, newcomer); // 25 counted of 50
      expect(await state(gate, ctx, p)).to.deep.equal([PENDING, 25]);
      await gate.vote(ctx, p, e[30]);
      expect(await state(gate, ctx, p)).to.deep.equal([ACTIVE, 26]);
    });

    it("keeps one vote per Endorser and needs a seat and the bar", async function () {
      const ctx = await deployDaoFixture({ endorserCount: 6 });
      const { dao, gov, deployer, signers } = ctx;
      const p = await proposals(ctx);
      await gate.vote(ctx, p, signers[1]);
      expect(await gate.voted(ctx, p, signers[1])).to.equal(true);
      await expectError(gate.vote(ctx, p, signers[1]), "EndorserAlreadyVoted");
      await expectError(gate.vote(ctx, p, signers[19]), "OnlyEndorser");
      await sellBelowBar(dao, gov, signers[2], deployer, inv(2));
      await expectError(gate.vote(ctx, p, signers[2]), "EndorserNotEligible");
    });

    // PoC verify-2 V2_poc.js and ceo-gov poc-ceo.js "C": one seat's support and bar passed along 26 wallets
    // gave the 26 votes of a mainnet gate, without a single other Endorser. Now only 3 new wallets can be seated in
    // 7 days, and a proposal waits 72 hours for its Endorser votes.
    it("one seat's bar passed from wallet to wallet: the 4th is refused and leavers' votes never add up", async function () {
      const ctx = await deployDaoFixture({
        endorserCount: 26,
        settings: {
          endorserVotesForCeoPass: 14,
          endorserVotesForFundingPass: 14,
          minSeatSupportUsd: 10000n * 10n ** 18n,
        },
      });
      const { dao, gov, mockFeed } = ctx;
      const start = await now();
      const p = await proposals(ctx);
      const submitted = await now();
      const wallets = await makeVoters(ctx, 4, "0.2", "m12-rot");
      await dao.transfer(wallets[0].address, inv(10)); // the one bar stake
      /// Seat wallet `i` with the stake of the one before it, which gives up its seat first.
      const rotate = async (i) => {
        const w = wallets[i];
        if (i > 0) {
          const previous = wallets[i - 1];
          await gov.connect(previous).renounceEndorserShip();
          await dao.connect(previous).transfer(w.address, inv(10));
        }
        // A fresh backer each time: the support behind an earlier seat is locked (H2b).
        const [backer] = await makeVoters(ctx, 1, "10", `m12-rot-backer-${i}`);
        await seat(ctx, backer, w);
      };
      for (let i = 0; i < 3; i++) {
        await rotate(i);
        await gate.vote(ctx, p, wallets[i]);
        // Only the vote of the wallet seated now counts.
        expect(await state(gate, ctx, p)).to.deep.equal([PENDING, 1]);
      }
      await expectError(rotate(3), "NewEndorserLimit");
      await expectError(gate.vote(ctx, p, wallets[3]), "OnlyEndorser");

      // Still refused when the proposal is about to run out.
      await timeTo(start + 72 * 3600 - 600);
      await mockFeed.pushRound(1000n * 10n ** 8n, await now());
      await expectError(gov.challengeEndorser(wallets[3].address), "NewEndorserLimit");
      for (const w of wallets) expect(await gate.voted(ctx, p, w)).to.equal(false);
      await gate.vote(ctx, p, board(ctx, 26)[1]); // the count is this one vote, not 4
      expect(await state(gate, ctx, p)).to.deep.equal([PENDING, 1]);

      await timeTo(submitted + 72 * 3600);
      await expectError(gate.vote(ctx, p, board(ctx, 26)[2]), "VotingEnded");
    });
  });
}

describe("RV09 M12: only the FundingManagerContract records funding endorsements", function () {
  it("rejects a direct call to the GovernanceManager", async function () {
    const { gov, signers } = await deployDaoFixture({ endorserCount: 6 });
    await expectError(gov.connect(signers[1]).endorseFunding(signers[1].address, 0, 0), "OnlyFundingManager");
  });
});
