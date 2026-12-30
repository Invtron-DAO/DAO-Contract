const { ethers } = require("hardhat");
const { expect } = require("chai");
const f = require("./fixtures");

const ZERO = ethers.constants.AddressZero;
const refreshFeed = async (feed) => feed.pushRound(1000n * 10n ** 8n, (await f.now()) - 3600);

/// A $10 soft cap and a $40 hard cap, naming `percent` as the daily limit seen on the submission form.
const details = (percent, overrides = {}) =>
  f.fundingDetails({ softCapAmount: 10e6, hardCapAmount: 40e6, dailyLimitPercent: percent, ...overrides });

/// Submit such a request, naming the present limit. Nothing is voted yet. Returns its id.
async function submit(ctx) {
  const { dao, fundingMgr } = ctx;
  await dao.approve(dao.address, ethers.utils.parseUnits("10", 18));
  await fundingMgr.createFundingRequest(details(await dao.dailyLimitPercent()));
  return (await fundingMgr.nextFundingRequestId()).toNumber() - 1;
}

/// `n` new voters in favour. Each ballot counts for $1 (a tenth of the soft cap), so the request raises $n.
async function vote(ctx, id, n, tag) {
  for (const v of await f.makeVoters(ctx, n, "10", tag)) await f.castVote(ctx.fundingMgr, v, id, v.address, true);
}

/// Release and execute a request whose vote has passed. Returns the receipt of the execution.
async function releaseAndExecute(ctx, id) {
  const { fundingMgr, gov, signers } = ctx;
  await fundingMgr.connect(await ethers.getSigner(await gov.currentCeo())).releaseFundingRequest(id);
  const rc = await (await fundingMgr.mintTokensForFundingRequest(id)).wait();
  await refreshFeed(ctx.mockFeed);
  return rc;
}

/// A request that raised $15 (not its soft cap of $10), released and executed. It takes the setting of this moment.
async function execute(ctx, tag = "daily") {
  const id = await submit(ctx);
  await f.endorseFunding(ctx, id);
  await vote(ctx, id, 15, tag);
  await f.toAfterVoting(ctx.fundingMgr, id);
  await releaseAndExecute(ctx, id);
  return id;
}

/// An executed request, submitted while the global setting was `percent`.
async function setup(endorserCount = 26, percent = 10) {
  const ctx = await f.deployDaoFixture({ endorserCount, settings: { ceoRemovalVotes: 10 } });
  if (percent !== 10) await ctx.dao.setDailyLimitPercent(percent);
  const id = await execute(ctx);
  const { limit, remaining } = await ctx.dao.getExchangeState(id);
  return { ...ctx, ctx, id, funded: remaining, original: limit };
}

const usd = (n) => ethers.utils.parseUnits(String(n), 18); // INV-USD, 18 decimals
const percentOf = async (fundingMgr, id) => (await fundingMgr.dailyLimitPercentOf(id)).toString();
/// The amounts of the DailyLimitSet events in a receipt, with their request.
const limitsSet = (dao, rc) =>
  f.eventsOf(dao, rc, "DailyLimitSet").map((e) => [e.args.requestId.toNumber(), e.args.newLimit.toString()]);
const limitOf = async (dao, id) => (await dao.getExchangeState(id)).limit.toString();

/// Endorsers 1..n (signer 0 is the E-CEO) approve the open change.
async function approve({ gov, signers }, id, braked, from, to) {
  let rc;
  for (let i = from; i <= to; i++) rc = await (await gov.connect(signers[i]).voteOnExchangeBrake(id, braked)).wait();
  return rc;
}

describe("RV09 DAILY: one global daily conversion limit", function () {
  it("is 10% by default, and a change applies only to requests submitted afterwards (BIZ-12)", async function () {
    const { ctx, dao, id, funded, original } = await setup();
    expect((await dao.dailyLimitPercent()).toString()).to.equal("10");
    expect(original.toString()).to.equal(funded.div(10).toString());

    const rc = await (await dao.setDailyLimitPercent(1)).wait();
    expect(rc.events.find((e) => e.event === "DailyLimitPercentSet").args.percent.toString()).to.equal("1");
    expect(await limitOf(dao, id)).to.equal(original.toString());
    await dao.exchangeInvUsdForInv(id, original);

    const next = await execute(ctx, "daily-next"); // submitted after the change
    const state = await dao.getExchangeState(next);
    expect(state.limit.toString()).to.equal(state.remaining.div(100).toString());
    await f.expectError(dao.exchangeInvUsdForInv(next, state.limit.add(1)), "ExceedsDailyLimit");
  });

  it("is set by the E-CEO only, from 1 to 100, and there is no per-request setter", async function () {
    const { dao, fundingMgr, signers } = await setup();
    await f.expectError(dao.connect(signers[5]).setDailyLimitPercent(50), "OnlyCeo");
    await f.expectError(dao.setDailyLimitPercent(0), "InvalidPercent");
    await f.expectError(dao.setDailyLimitPercent(101), "InvalidPercent");
    await dao.setDailyLimitPercent(100);
    expect(dao.setDailyExchangeLimit).to.equal(undefined);
    // The request's own percentage can only be read.
    const names = Object.keys(fundingMgr.interface.functions).filter((n) => /dailyLimit/i.test(n));
    expect(names).to.deep.equal(["dailyLimitPercentOf(uint256)"]);
  });
});

describe("RV09 DAILY: a request's limit is fixed when it is submitted", function () {
  it("can be read right after the submission, before anybody voted", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    await dao.setDailyLimitPercent(35);
    const next = (await fundingMgr.nextFundingRequestId()).toNumber();
    expect(await percentOf(fundingMgr, next)).to.equal("0"); // no request yet

    const id = await submit(ctx);
    expect(await percentOf(fundingMgr, id)).to.equal("35");
    expect(await fundingMgr.fundingStatus(id)).to.equal(0); // Pending: no Endorser has voted
    expect(await limitOf(dao, id)).to.equal("0"); // an amount exists only once it is executed
  });

  it("no change of the global setting between submission and execution touches it", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    await dao.setDailyLimitPercent(25);
    const id = await submit(ctx);
    const change = async (percent) => {
      await dao.setDailyLimitPercent(percent);
      expect(await percentOf(fundingMgr, id), `after a change to ${percent}`).to.equal("25");
    };

    await change(50); // while it waits for the Endorsers
    await f.endorseFunding(ctx, id);
    await change(60); // holder vote open, no ballot yet
    await vote(ctx, id, 7, "steps-a");
    await change(2); // in the middle of the holder vote
    await vote(ctx, id, 8, "steps-b");
    await f.toAfterVoting(fundingMgr, id);
    await change(70); // vote over, not released
    await fundingMgr.releaseFundingRequest(id);
    await change(100); // right before the execution
    const rc = await (await fundingMgr.mintTokensForFundingRequest(id)).wait();
    await refreshFeed(ctx.mockFeed);

    // $15 raised against a soft cap of $10: the percentage is of what was funded.
    const limit = usd("3.75");
    expect((await dao.getExchangeState(id)).remaining.toString()).to.equal(usd(15).toString());
    expect(await limitOf(dao, id)).to.equal(limit.toString());
    expect(limitsSet(dao, rc)).to.deep.equal([[id, limit.toString()]]);
    expect(await percentOf(fundingMgr, id)).to.equal("25");
    await f.expectError(dao.exchangeInvUsdForInv(id, limit.add(1)), "ExceedsDailyLimit");
    await dao.exchangeInvUsdForInv(id, limit);
  });

  it("two open requests keep their own percentages, and each gets its own when executed", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, fundingMgr } = ctx;
    await dao.setDailyLimitPercent(20);
    const first = await submit(ctx);
    await dao.setDailyLimitPercent(40);
    const second = await submit(ctx); // after the change: the new setting
    expect(await percentOf(fundingMgr, first)).to.equal("20");
    expect(await percentOf(fundingMgr, second)).to.equal("40");

    await f.endorseFunding(ctx, first);
    await f.endorseFunding(ctx, second);
    await vote(ctx, first, 15, "two-first");
    await vote(ctx, second, 25, "two-second");
    await f.toAfterVoting(fundingMgr, second);

    // The later request is executed first, with a global setting that neither of them has.
    await dao.setDailyLimitPercent(100);
    const rcSecond = await releaseAndExecute(ctx, second);
    await dao.setDailyLimitPercent(5);
    const rcFirst = await releaseAndExecute(ctx, first);

    expect(limitsSet(dao, rcSecond)).to.deep.equal([[second, usd(10).toString()]]); // 40% of $25
    expect(limitsSet(dao, rcFirst)).to.deep.equal([[first, usd(3).toString()]]); // 20% of $15
    expect(await limitOf(dao, second)).to.equal(usd(10).toString());
    expect(await limitOf(dao, first)).to.equal(usd(3).toString());
    await f.expectError(dao.exchangeInvUsdForInv(first, usd(3).add(1)), "ExceedsDailyLimit");
    await f.expectError(dao.exchangeInvUsdForInv(second, usd(10).add(1)), "ExceedsDailyLimit");
  });

  it("a new E-CEO's setting does not touch a request submitted before", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, mockFeed, signers, deployer } = ctx;
    await dao.setDailyLimitPercent(30);
    const id = await submit(ctx);
    await f.endorseFunding(ctx, id);
    await vote(ctx, id, 15, "successor");
    await f.toAfterVoting(fundingMgr, id);

    // The vote is over and the request not released: a new E-CEO is elected and takes over.
    const next = signers[1];
    await whitelist.recordVerification(next.address, f.ROLE_ALL, (await f.now()) + f.YEAR, f.makeCommitment("next"));
    await dao.transfer(next.address, usd(100));
    await dao.connect(next).approve(dao.address, usd(1));
    await refreshFeed(mockFeed);
    await gov.connect(next).applyForCeo();
    const application = (await gov.nextCeoApplicationId()).toNumber() - 1;
    await f.endorseCeo(ctx, application);
    await gov.voteOnCeoByUser(application, true, deployer.address);
    await f.increaseTime(72 * 3600 + 1);
    await gov.finalizeCeoVote(application);
    await f.increaseTime(360 * 3600);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(next.address);

    await dao.connect(next).setDailyLimitPercent(2);
    expect(await percentOf(fundingMgr, id)).to.equal("30");
    const rc = await releaseAndExecute(ctx, id);
    expect(limitsSet(dao, rc)).to.deep.equal([[id, usd("4.5").toString()]]); // 30% of $15
    expect(await limitOf(dao, id)).to.equal(usd("4.5").toString());
    expect(await percentOf(fundingMgr, await submit(ctx))).to.equal("2");
  });

  it("only the FundingManagerContract can set a request's limit in the DAO", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, gov, signers, deployer } = ctx;
    const id = await submit(ctx);
    const [stranger] = await f.makeVoters(ctx, 1, "10", "hook");
    await ethers.provider.send("hardhat_impersonateAccount", [gov.address]);
    await ethers.provider.send("hardhat_setBalance", [gov.address, "0x56BC75E2D63100000"]);
    // the E-CEO (who is also the proposer here), an Endorser, a plain holder and the other manager contract
    for (const who of [deployer, signers[1], stranger, await ethers.getSigner(gov.address)]) {
      await f.expectError(dao.connect(who).callStatic.seedExchangeRemaining(id, usd(1000), 100), "OnlyFundingManager");
    }
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [gov.address]);
    expect(await limitOf(dao, id)).to.equal("0");
    expect((await dao.outstandingInvUsd()).toString()).to.equal("0");
  });
});

/// A startup of its own (in the other tests the E-CEO is also the proposer) with 10 INV, and a separate treasury.
async function startupSetup(options) {
  const ctx = await f.deployDaoFixture(options);
  const [startup] = await f.makeVoters(ctx, 1, "10", "startup");
  await ctx.verify(startup.address, f.ROLE_FOUNDER);
  const treasury = ctx.signers[9];
  await ctx.dao.setTreasuryOwner(treasury.address);
  return { ...ctx, startup, treasury };
}
const approveFee = ({ dao, startup }) => dao.connect(startup).approve(dao.address, usd(10)); // 10 INV

/// Everything a submission could change: the fee money, the next id and what is stored under it.
async function traces({ dao, fundingMgr, startup, treasury }) {
  const next = await fundingMgr.nextFundingRequestId();
  return JSON.stringify([
    await dao.balanceOf(startup.address),
    await dao.balanceOf(treasury.address),
    await dao.allowance(startup.address, dao.address),
    next,
    await fundingMgr.fundingRequests(next),
    await fundingMgr.dailyLimitPercentOf(next),
  ]);
}

/// Put the calls into one block, in this order, and check that they are mined in it. Returns their receipts.
async function inOneBlock(calls) {
  // The same fee for all, so the block keeps the order in which they were sent.
  const gwei = (n) => ethers.utils.parseUnits(String(n), "gwei");
  const overrides = { gasLimit: 1_000_000, maxFeePerGas: gwei(100), maxPriorityFeePerGas: gwei(1) };
  const sent = [];
  await ethers.provider.send("evm_setAutomine", [false]);
  try {
    for (const call of calls) sent.push(await call(overrides));
    await ethers.provider.send("evm_mine", []);
  } finally {
    await ethers.provider.send("evm_setAutomine", [true]);
  }
  const receipts = await Promise.all(sent.map((tx) => ethers.provider.getTransactionReceipt(tx.hash)));
  expect(receipts.map((r) => [r.blockNumber, r.transactionIndex])).to.deep.equal(
    calls.map((_, i) => [receipts[0].blockNumber, i])
  );
  return receipts;
}

/// The first four bytes of what a mined, failed transaction answered: they name its error.
async function errorOf(receipt) {
  const quiet = { disableStack: true, disableMemory: true, disableStorage: true };
  const { returnValue } = await ethers.provider.send("debug_traceTransaction", [receipt.transactionHash, quiet]);
  return returnValue.replace(/^0x/, "").slice(0, 8);
}
const DAILY_LIMIT_CHANGED = ethers.utils.id("DailyLimitChanged()").slice(2, 10);

describe("RV09 DAILY: the submission names the limit the startup saw", function () {
  it("is refused when it names another percentage than the present one: higher, lower or 0", async function () {
    const ctx = await startupSetup();
    const { dao, fundingMgr, startup } = ctx;
    await approveFee(ctx);
    const send = (percent) => fundingMgr.connect(startup).createFundingRequest(details(percent));
    const refused = async (...named) => {
      for (const percent of named) await f.expectError(send(percent), "DailyLimitChanged");
    };

    await refused(9, 11, 1, 100, 0); // the setting is 10
    await dao.setDailyLimitPercent(50);
    await refused(10, 49, 51, 0); // 10 was right a moment ago
    expect((await fundingMgr.nextFundingRequestId()).toNumber()).to.equal(0);
    await send(50);
    expect(await percentOf(fundingMgr, 0)).to.equal("50");
  });

  it("a refused submission costs no fee, uses up no request id and leaves nothing behind", async function () {
    const ctx = await startupSetup();
    const { dao, fundingMgr, startup, treasury } = ctx;
    await approveFee(ctx);
    const before = await traces(ctx);
    const block = await ethers.provider.getBlockNumber();

    // A given gas limit: the transaction is really sent and mined, not only tried out.
    const send = fundingMgr.connect(startup).createFundingRequest(details(25), { gasLimit: 1_000_000 });
    await f.expectError(send, "DailyLimitChanged");
    expect(await ethers.provider.getBlockNumber()).to.equal(block + 1);
    expect(await traces(ctx)).to.equal(before);
    expect((await fundingMgr.fundingRequests(0)).proposer).to.equal(ZERO);

    // The next good one is request 0 and pays the $200 fee once: 0.2 INV at $1,000, half of it to the treasury.
    const paid = await dao.balanceOf(startup.address);
    const got = await dao.balanceOf(treasury.address);
    await fundingMgr.connect(startup).createFundingRequest(details(10));
    expect(await fundingMgr.proposerOf(0)).to.equal(startup.address);
    expect(paid.sub(await dao.balanceOf(startup.address)).toString()).to.equal(usd("0.2").toString());
    expect((await dao.balanceOf(treasury.address)).sub(got).toString()).to.equal(usd("0.1").toString());
  });

  it("is refused before the fee is asked for", async function () {
    const ctx = await startupSetup();
    const { fundingMgr, startup } = ctx;
    const send = (percent) => fundingMgr.connect(startup).createFundingRequest(details(percent));
    // No approval for the fee yet: a wrong percentage is still what gets reported.
    await f.expectError(send(25), "DailyLimitChanged");
    await f.expectError(send(10), "ERC20InsufficientAllowance");
  });

  it("the E-CEO cannot slip 1% in and back out around a submission: it fails and nothing is lost", async function () {
    const ctx = await startupSetup();
    const { dao, fundingMgr, startup } = ctx;
    await approveFee(ctx);
    const before = await traces(ctx);

    const receipts = await inOneBlock([
      (o) => dao.setDailyLimitPercent(1, o), // the E-CEO
      (o) => fundingMgr.connect(startup).createFundingRequest(details(10), o),
      (o) => dao.setDailyLimitPercent(10, o),
    ]);
    expect(receipts.map((r) => r.status)).to.deep.equal([1, 0, 1]);
    expect(await errorOf(receipts[1])).to.equal(DAILY_LIMIT_CHANGED);
    expect(await traces(ctx)).to.equal(before);
  });

  it("after a change just before it, the same submission works once it names the new percentage", async function () {
    const ctx = await startupSetup();
    const { dao, fundingMgr, startup } = ctx;
    await approveFee(ctx);
    const send = (percent) => (o) => fundingMgr.connect(startup).createFundingRequest(details(percent), o);

    const late = await inOneBlock([(o) => dao.setDailyLimitPercent(1, o), send(10)]);
    expect(late.map((r) => r.status)).to.deep.equal([1, 0]);
    expect(await errorOf(late[1])).to.equal(DAILY_LIMIT_CHANGED);

    // Sent again with 1. A change that follows it, in the same block, is too late.
    const again = await inOneBlock([send(1), (o) => dao.setDailyLimitPercent(100, o)]);
    expect(again.map((r) => r.status)).to.deep.equal([1, 1]);
    expect(await percentOf(fundingMgr, 0)).to.equal("1");
  });

  it("the request keeps the named percentage, and that is its limit once executed", async function () {
    const ctx = await startupSetup();
    const { dao, fundingMgr, startup } = ctx;
    await dao.setDailyLimitPercent(40);
    await approveFee(ctx);
    await fundingMgr.connect(startup).createFundingRequest(details(40));
    expect(await percentOf(fundingMgr, 0)).to.equal("40");
    expect((await fundingMgr.fundingRequests(0)).details.dailyLimitPercent.toString()).to.equal("40");
    for (const none of [1, 1000, ethers.constants.MaxUint256]) expect(await percentOf(fundingMgr, none)).to.equal("0");

    await dao.setDailyLimitPercent(3);
    await f.endorseFunding(ctx, 0);
    await vote(ctx, 0, 15, "named");
    await f.toAfterVoting(fundingMgr, 0);
    const rc = await releaseAndExecute(ctx, 0);
    expect(limitsSet(dao, rc)).to.deep.equal([[0, usd(6).toString()]]); // 40% of $15
    await f.expectError(dao.connect(startup).exchangeInvUsdForInv(0, usd(6).add(1)), "ExceedsDailyLimit");
    await dao.connect(startup).exchangeInvUsdForInv(0, usd(6));
  });

  it("with the right percentage, every other check of the submission still reports its own error", async function () {
    const ctx = await startupSetup({ settings: { minSoftCap: 5e6 } });
    const { fundingMgr, mockFeed, startup } = ctx;
    const [unverified] = await f.makeVoters(ctx, 1, "1", "daily-unverified");
    const send = (overrides, who = startup) => fundingMgr.connect(who).createFundingRequest(details(10, overrides));

    await f.expectError(send({}, unverified), "NotVerified");
    for (const caps of [{ softCapAmount: 0 }, { hardCapAmount: 0 }, { softCapAmount: 41e6 }]) {
      await f.expectError(send(caps), "InvalidFundingCaps");
    }
    await f.expectError(send({ softCapAmount: 4e6 }), "SoftCapTooLow");
    await f.expectError(send({ valuation: 0 }), "InvalidValuation");
    await f.expectError(send({ agreementHash: ethers.constants.HashZero }), "AgreementHashRequired");
    await f.expectError(send({}), "ERC20InsufficientAllowance");
    await approveFee(ctx);
    await f.increaseTime(2 * 86400); // no price round for two days
    await f.expectError(send({}), "OracleStale");
    await refreshFeed(mockFeed);
    await send({});
  });
});

describe("RV09 DAILY: the brake on one request", function () {
  it("the E-CEO alone cannot lower a request's limit", async function () {
    const { dao, gov, id, original } = await setup();
    const rc = await (await gov.openExchangeBrake(id, true)).wait();
    expect(rc.events.find((e) => e.event === "ExchangeBrakeOpened").args.braked).to.equal(true);
    expect(await gov.exchangeBrakeOpen(id)).to.equal(true);
    expect(await limitOf(dao, id)).to.equal(original.toString());
    // The hook belongs to GovernanceManager.
    await f.expectError(dao.setExchangeBrake(id, true), "OnlyGovernance");
  });

  it("the Endorsers alone cannot, and nobody but the sitting E-CEO can open it", async function () {
    const { dao, gov, signers, id, original } = await setup();
    await f.expectError(gov.connect(signers[1]).voteOnExchangeBrake(id, true), "ExchangeBrakeNotOpen");
    await f.expectError(gov.connect(signers[1]).openExchangeBrake(id, true), "OnlyCeo");
    expect(await limitOf(dao, id)).to.equal(original.toString());
  });

  it("together they lower it to 1% of the funded amount and restore it, with fresh votes", async function () {
    const ctx = await setup(26, 30);
    const { dao, gov, signers, id, funded, original } = ctx;
    expect(original.toString()).to.equal(funded.mul(30).div(100).toString()); // its own 30%
    await dao.setDailyLimitPercent(60);
    await gov.openExchangeBrake(id, true);
    await approve(ctx, id, true, 1, 13);
    await f.expectError(gov.connect(signers[1]).voteOnExchangeBrake(id, true), "EndorserAlreadyVoted");
    await f.expectError(gov.connect(signers[14]).voteOnExchangeBrake(id, false), "ExchangeBrakeNotOpen");
    expect((await gov.exchangeBrakeVotesCounted(id)).toString()).to.equal("13");
    expect(await limitOf(dao, id)).to.equal(original.toString()); // 13 of 26 is not a majority

    const rc = await approve(ctx, id, true, 14, 14);
    const one = funded.div(100);
    expect(limitsSet(dao, rc)).to.deep.equal([[id, one.toString()]]);
    expect(await dao.exchangeBraked(id)).to.equal(true);
    expect(await limitOf(dao, id)).to.equal(one.toString());
    expect(await gov.exchangeBrakeOpen(id)).to.equal(false);
    await f.expectError(dao.exchangeInvUsdForInv(id, one.add(1)), "ExceedsDailyLimit");
    await dao.exchangeInvUsdForInv(id, one);
    // A change of the global limit does not move a braked request either.
    await dao.setDailyLimitPercent(100);
    expect(await limitOf(dao, id)).to.equal(one.toString());

    await f.expectError(gov.openExchangeBrake(id, true), "ExchangeBrakeNotOpen");
    await f.expectError(gov.connect(signers[1]).voteOnExchangeBrake(id, false), "ExchangeBrakeNotOpen");
    await gov.openExchangeBrake(id, false);
    expect((await gov.exchangeBrakeVotesCounted(id)).toString()).to.equal("0");
    expect(await gov.exchangeBrakeVoted(id, signers[1].address)).to.equal(false);
    await approve(ctx, id, false, 1, 13);
    expect(await limitOf(dao, id)).to.equal(one.toString());
    const lifted = await approve(ctx, id, false, 14, 14);
    expect(await dao.exchangeBraked(id)).to.equal(false);
    // Back to the request's own 30%, not to the global setting (now 100).
    expect(limitsSet(dao, lifted)).to.deep.equal([[id, original.toString()]]);
    expect(await limitOf(dao, id)).to.equal(original.toString());
  });

  it("on a small board a majority is not enough: it needs ceoRemovalVotes too", async function () {
    const ctx = await setup(12); // 7 are a majority, 10 are the minimum
    const { dao, gov, id, funded, original } = ctx;
    await gov.openExchangeBrake(id, true);
    await approve(ctx, id, true, 1, 9);
    expect((await gov.exchangeBrakeVotesCounted(id)).toString()).to.equal("9");
    expect(await limitOf(dao, id)).to.equal(original.toString());
    await approve(ctx, id, true, 10, 10);
    expect(await limitOf(dao, id)).to.equal(funded.div(100).toString());
  });

  it("votes are for one request only", async function () {
    const ctx = await setup();
    const { gov, signers, id } = ctx;
    const other = await execute(ctx.ctx, "daily-other");
    await gov.openExchangeBrake(id, true);
    await gov.openExchangeBrake(other, true);
    await approve(ctx, id, true, 1, 5);
    expect((await gov.exchangeBrakeVotesCounted(other)).toString()).to.equal("0");
    await gov.connect(signers[1]).voteOnExchangeBrake(other, true);
  });

  it("needs an executed request with INV-USD left", async function () {
    const ctx = await setup();
    const { dao, gov, id } = ctx;
    await f.expectError(gov.openExchangeBrake(id + 5, true), "ExchangeDisabled");
    await f.expectError(gov.openExchangeBrake(id, false), "ExchangeBrakeNotOpen");
    await dao.setDailyLimitPercent(100);
    const all = await execute(ctx.ctx, "daily-all");
    await dao.exchangeInvUsdForInv(all, (await dao.getExchangeState(all)).remaining);
    await f.expectError(gov.openExchangeBrake(all, true), "ExchangeDisabled");
  });

  it("an opening ends with the E-CEO's seat", async function () {
    const ctx = await setup();
    const { gov, signers, id } = ctx;
    await gov.openExchangeBrake(id, true);
    for (let i = 1; i <= 14; i++) await gov.connect(signers[i]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ZERO);
    expect(await gov.exchangeBrakeOpen(id)).to.equal(false);
    await f.expectError(gov.connect(signers[1]).voteOnExchangeBrake(id, true), "ExchangeBrakeNotOpen");
  });
});

describe("RV09 VIEW: outstanding INV-USD against the yearly cap", function () {
  const read = async (dao) => (await dao.conversionCapacity()).map((x) => x.toString());

  it("reports outstanding INV-USD, the INV it needs and the cap left, after execution and conversion", async function () {
    const ctx = await f.deployDaoFixture();
    const { dao, mockFeed } = ctx;
    const cap = ethers.utils.parseUnits("50000000", 18);
    expect(await read(dao)).to.deep.equal(["0", "0", cap.toString()]);

    const id = await execute(ctx);
    const funded = (await dao.getExchangeState(id)).remaining;
    const price = 1000; // the mock feed, in USD per INV
    const before = (await dao.yearlyMintState()).remaining; // the cap is shared with rewards
    expect(await read(dao)).to.deep.equal([funded.toString(), funded.div(price).toString(), before.toString()]);

    const usd = funded.div(10);
    await dao.exchangeInvUsdForInv(id, usd);
    const left = funded.sub(usd);
    expect(await read(dao)).to.deep.equal([left.toString(), left.div(price).toString(), before.sub(usd.div(price)).toString()]);

    // Another execution adds to the total.
    const next = await execute(ctx, "view-next");
    const both = left.add((await dao.getExchangeState(next)).remaining);
    expect((await dao.outstandingInvUsd()).toString()).to.equal(both.toString());

    // A dead feed: the INV needed is unknown.
    await f.increaseTime(2 * 86400);
    const dead = await dao.conversionCapacity();
    expect(dead.outstanding.toString()).to.equal(both.toString());
    expect(dead.invNeeded.toString()).to.equal(ethers.constants.MaxUint256.toString());
    await refreshFeed(mockFeed);
    expect((await dao.conversionCapacity()).invNeeded.toString()).to.equal(both.div(price).toString());
  });
});
