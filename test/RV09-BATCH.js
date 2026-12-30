const { expect } = require("chai");
const { ethers } = require("hardhat");
const fx = require("./fixtures");
const { expectError, sharedFixture, file, filingStatus } = fx;

const HOUR = 3600;
const DAY = 24 * HOUR;
/// Most gas one transaction may use on Ethereum (EIP-7825). The test chain does not enforce it.
const TX_GAS_LIMIT = 16_777_216;
const num = (x) => x.toNumber();
const last = async (ctx) => num(await ctx.buyback.nextNumber()) - 1;
const names = (events) => events.map((e) => num(e.args.number));

/// The small board of `buybackFixture`, and three more Executed requests: two of the payer, one of the Endorser board[0].
async function moreStartups() {
  const ctx = await fx.buybackFixture();
  await ctx.verify(ctx.payer.address, fx.ROLE_FOUNDER);
  ctx.second = await fx.executedFundingRequest(ctx, "second", ctx.payer);
  ctx.third = await fx.executedFundingRequest(ctx, "third", ctx.payer);
  ctx.ownRequest = await fx.executedFundingRequest(ctx, "own", ctx.board[0]);
  return ctx;
}

/// What `act`, sent at time `at`, leaves for filing `n`: the filing, its status and deadline, its votes, its request's
/// totals, and its events. Undone afterwards.
async function outcome({ buyback, gov }, n, at, act) {
  const snapshot = await ethers.provider.send("evm_snapshot", []);
  await ethers.provider.send("evm_setNextBlockTimestamp", [at]);
  const rc = await (await act()).wait();
  const { filing, status, deadline } = await buyback.getFiling(n);
  const { totals } = await buyback.requestReport(filing.requestId);
  const events = rc.logs.map((l) => buyback.interface.parseLog(l)).filter((e) => e.args.number.eq(n));
  const result = [filing, status, deadline, await gov.buybackVotesCounted(n), totals, ...events.map((e) => `${e.name}(${e.args})`)].map(String);
  await ethers.provider.send("evm_revert", [snapshot]);
  return result;
}

describe("RV09 BATCH: an Endorser votes on several filings", function () {
  const ctx = sharedFixture(async () => {
    const c = await moreStartups();
    const { buyback, board, startup, payer, deployer } = c;
    const by = (from, requestId) => file(c, { from, requestId });
    const expired = await by(startup, c.requestId);
    await fx.increaseTime(73 * HOUR);
    const approved = await by(deployer, c.requestId);
    await fx.endorseFiling(c, approved);
    const own = [await by(board[0], c.ownRequest), await by(deployer, c.ownRequest)];
    c.open = [await by(payer, c.second), await by(deployer, c.second), await by(payer, c.third)];
    const voted = await by(deployer, c.third);
    await buyback.connect(board[0]).voteOnFiling(voted);
    await buyback.proposeLimit(1, 2 * HOUR);
    const limit = await last(c);
    await buyback.connect(board[1]).voteToPause();
    /// What the single function refuses when board[0] votes, and why.
    c.refused = [
      [expired, "FilingNotPending"], [approved, "FilingNotPending"], [own[0], "SelfVoting"], [own[1], "SelfVoting"],
      [voted, "EndorserAlreadyVoted"], [limit, "InvalidFiling"], [await last(c), "InvalidFiling"],
      [0, "InvalidFiling"], [999, "InvalidFiling"], [ethers.constants.MaxUint256, "InvalidFiling"],
    ];
    return c;
  });
  const state = (numbers) =>
    Promise.all(numbers.map(async (n) => `${await filingStatus(ctx, n)} ${await ctx.gov.buybackVotesCounted(n)}`));

  it("every filing that waits for the vote gets it, and what voteOnFiling would refuse is skipped", async function () {
    const { buyback, board, open, refused } = ctx;
    const voter = buyback.connect(board[0]);
    for (const [n, error] of refused) await expectError(voter.voteOnFiling(n), error);
    const skipped = refused.map(([n]) => n);
    const before = await state(skipped);

    const [a, b, c] = open;
    const rc = await (await voter.voteOnFilings([...skipped.slice(0, 5), a, b, ...skipped.slice(5), a, c, c])).wait();
    expect(names(fx.eventsOf(buyback, rc, "FilingVoted"))).to.deep.equal(open);
    expect(rc.logs.length).to.equal(3);
    expect(await state(open)).to.deep.equal(["Pending 1", "Pending 1", "Pending 1"]);
    expect(await state(skipped)).to.deep.equal(before);
  });

  it("does for each filing what voteOnFiling does, also with the vote that approves it", async function () {
    const { buyback, board, open } = ctx;
    for (const voter of [board[0], board[1], board[2]]) {
      const at = (await fx.now()) + 60;
      for (const n of open) {
        const several = await outcome(ctx, n, at, () => buyback.connect(voter).voteOnFilings(open));
        expect(several).to.deep.equal(await outcome(ctx, n, at, () => buyback.connect(voter).voteOnFiling(n)));
      }
      await buyback.connect(voter).voteOnFilings(open);
    }
    expect(await state(open)).to.deep.equal(["Endorsed 3", "Endorsed 3", "Endorsed 3"]);
  });

  it("a filing that another Endorser has just approved does not stop the others", async function () {
    const { buyback, board, open } = ctx;
    for (const e of board.slice(0, 2)) await buyback.connect(e).voteOnFilings(open);
    await buyback.connect(board[2]).voteOnFiling(open[1]);
    const rc = await (await buyback.connect(board[3]).voteOnFilings(open)).wait();
    expect(names(fx.eventsOf(buyback, rc, "FilingVoted"))).to.deep.equal([open[0], open[2]]);
    expect(names(fx.eventsOf(buyback, rc, "FilingEndorsed"))).to.deep.equal([open[0], open[2]]);
    // A vote that comes too late for all of them goes through and records nothing.
    expect((await (await buyback.voteOnFilings(open)).wait()).logs.length).to.equal(0);
  });

  it("fails for anyone who is not an eligible Endorser, whatever the list", async function () {
    const { buyback, gov, dao, board, startup, payer, signers, open } = ctx;
    await fx.sellBelowBar(dao, gov, board[1], payer, ethers.utils.parseUnits("5", 18));
    await gov.connect(board[2]).renounceEndorserShip();
    for (const list of [open, [999], []]) {
      for (const who of [startup, payer, signers[9], board[2]]) await expectError(buyback.connect(who).voteOnFilings(list), "OnlyEndorser");
      await expectError(buyback.connect(board[1]).voteOnFilings(list), "EndorserNotEligible");
    }
  });
});

describe("RV09 BATCH: the E-CEO confirms several filings", function () {
  const ctx = sharedFixture(async () => {
    const c = await moreStartups();
    const { buyback, payer, deployer, second, third } = c;
    const approved = async (options) => {
      const n = await file(c, options);
      await fx.endorseFiling(c, n);
      return n;
    };
    // Nobody files after it in its slot (E-CEO, third request), so its expiry is not stored: the status stays Endorsed.
    const lapsed = await approved({ from: deployer, requestId: third, usd: 10 });
    const unapproved = await file(c, { usd: 10, from: deployer });
    await fx.increaseTime(7 * DAY + HOUR);
    const rejected = await approved({ usd: 10 });
    await buyback.rejectFiling(rejected, ethers.utils.id("reason"));
    const paid = await fx.paidFiling(c, { usd: 10 });
    const closed = await fx.confirmedFiling(c, { usd: 0, last: true });
    const confirmed = await fx.confirmedFiling(c, { usd: 10 });
    const pending = await file(c, { usd: 10, from: deployer });
    c.ready = [
      await approved({ from: payer, requestId: second, usd: 500 }),
      await approved({ from: deployer, requestId: second, usd: 700, last: true }),
      await approved({ from: payer, requestId: third, usd: 0, last: true }),
    ];
    await buyback.proposeLimit(1, 2 * HOUR);
    /// What the single function refuses, and why.
    c.refused = [
      ...[lapsed, unapproved, rejected, paid, closed, confirmed, pending].map((n) => [n, "FilingNotEndorsed"]),
      ...[await last(c), 0, 999, ethers.constants.MaxUint256].map((n) => [n, "InvalidFiling"]),
    ];
    return c;
  });
  const statuses = (numbers) => Promise.all(numbers.map((n) => filingStatus(ctx, n)));

  it("every approved filing is confirmed as confirmFiling does it, and the others are skipped", async function () {
    const { buyback, ready, refused } = ctx;
    for (const [n, error] of refused) await expectError(buyback.confirmFiling(n), error);
    const skipped = refused.map(([n]) => n);
    const before = await statuses(skipped);
    expect((await buyback.getFiling(skipped[0])).filing.status).to.equal(2); // stored Endorsed
    expect(await filingStatus(ctx, skipped[0])).to.equal("Expired");
    const [a, b, c] = ready;
    const list = [...skipped.slice(0, 6), a, b, ...skipped.slice(6), a, c, c];

    const at = (await fx.now()) + 60;
    for (const n of ready) {
      const several = await outcome(ctx, n, at, () => buyback.confirmFilings(list));
      expect(several).to.deep.equal(await outcome(ctx, n, at, () => buyback.confirmFiling(n)));
    }

    const rc = await (await buyback.confirmFilings(list)).wait();
    expect(names(fx.eventsOf(buyback, rc, "FilingConfirmed"))).to.deep.equal(ready);
    expect(names(fx.eventsOf(buyback, rc, "RequestClosed"))).to.deep.equal([c]); // the last one with the amount zero
    expect(rc.logs.length).to.equal(4);
    expect(await statuses(ready)).to.deep.equal(["Confirmed", "Confirmed", "Closed"]);
    expect(await statuses(skipped)).to.deep.equal(before);
  });

  it("fails for anyone but the E-CEO, and with an empty seat for everyone", async function () {
    const { buyback, gov, board, startup, ready } = ctx;
    for (const list of [ready, [999], []]) {
      for (const who of [board[0], startup]) await expectError(buyback.connect(who).confirmFilings(list), "OnlyCeo");
    }
    for (const e of board.slice(0, 3)) await gov.connect(e).voteToRemoveCeo();
    await expectError(buyback.confirmFilings(ready), "OnlyCeo");
    expect(await statuses(ready)).to.deep.equal(["Endorsed", "Endorsed", "Endorsed"]);
  });

  it("fails during a handover; the successor confirms afterwards", async function () {
    const { buyback, gov, dao, startup, ready } = ctx;
    const [next] = await fx.makeVoters(ctx, 1, "100", "successor");
    await ctx.verify(next.address);
    await dao.connect(next).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await fx.freshPrice(ctx);
    await gov.connect(next).applyForCeo();
    await fx.endorseCeo(ctx, 1);
    await gov.connect(startup).voteOnCeoByUser(1, true, startup.address);
    await fx.timeTo(num((await gov.ceoApplications(1)).deadline));
    await gov.finalizeCeoVote(1);
    for (const list of [ready, []]) {
      await expectError(buyback.confirmFilings(list), "CeoHandoverFreeze");
      await expectError(buyback.connect(next).confirmFilings(list), "OnlyCeo");
    }
    await fx.increaseTime(15 * DAY);
    await gov.activateElectedCeo();
    await expectError(buyback.confirmFilings(ready), "OnlyCeo");
    await buyback.connect(next).confirmFilings(ready);
    expect(await statuses(ready)).to.deep.equal(["Confirmed", "Confirmed", "Closed"]);
  });
});

describe("RV09 BATCH: a full board", function () {
  this.timeout(180000);
  const ctx = {};
  before(async function () {
    Object.assign(ctx, await fx.deployDaoFixture({ endorserCount: 50 }));
    const { dao, fundingMgr, buyback, signers, extraEndorsers } = ctx;
    [ctx.startup] = await fx.makeVoters(ctx, 1, "100", "full-board");
    await ctx.verify(ctx.startup.address, fx.ROLE_FOUNDER);
    await dao.connect(ctx.startup).approve(dao.address, ethers.constants.MaxUint256);
    ctx.board = signers.concat(extraEndorsers);
    ctx.numbers = [];
    for (let id = 0; id < 50; id++) {
      await fundingMgr.connect(ctx.startup).createFundingRequest(fx.fundingDetails());
      // The funding votes are not the subject here: write Executed (4) into the request's status, field 13 of the
      // struct in the mapping at slot 3.
      const request = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["uint256", "uint256"], [id, 3]));
      await ethers.provider.send("hardhat_setStorageAt", [
        fundingMgr.address, ethers.BigNumber.from(request).add(13).toHexString(), ethers.utils.hexZeroPad("0x04", 32),
      ]);
      expect(await fundingMgr.fundingStatus(id)).to.equal(4);
      ctx.numbers.push(await file(ctx, { requestId: id }));
    }
    expect(num(await ctx.gov.eligibleEndorserCount())).to.equal(50);
    expect(num(await buyback.MAX_FILINGS_PER_CALL())).to.equal(50);
  });

  it("neither function takes more than 50 filings", async function () {
    const { buyback, numbers } = ctx;
    const unknown = numbers.map((n) => n + 1000);
    for (const name of ["voteOnFilings", "confirmFilings"]) {
      await buyback[name](unknown); // the deployer is an Endorser and the E-CEO
      await expectError(buyback[name]([...unknown, 1]), "TooManyFilings");
    }
  });

  it("50 Endorsers approve 50 filings and the E-CEO confirms them, each within the gas of one transaction", async function () {
    const { buyback, board, numbers } = ctx;
    const gas = async (tx) => num((await (await tx).wait()).gasUsed);
    const votes = [];
    for (const e of board.slice(0, 26)) votes.push(await gas(buyback.connect(e).voteOnFilings(numbers, { gasLimit: TX_GAS_LIMIT })));
    const states = async () => [...new Set(await Promise.all(numbers.map((n) => filingStatus(ctx, n))))];
    expect(await states()).to.deep.equal(["Endorsed"]);
    const confirmation = await gas(buyback.confirmFilings(numbers, { gasLimit: TX_GAS_LIMIT }));
    expect(await states()).to.deep.equal(["Confirmed"]);
    expect(Math.max(...votes, confirmation)).to.be.lessThan(TX_GAS_LIMIT);
    if (process.env.SHOW_GAS) console.log(`      first vote ${votes[0]}, second ${votes[1]}, deciding vote ${votes[25]}, confirmation ${confirmation}`);
  });
});
