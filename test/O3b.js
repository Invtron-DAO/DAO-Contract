const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
const { deployDaoFixture, sellBelowBar, expectError, now, eventsOf } = require("./fixtures");

const P = (usd) => BigInt(usd) * 10n ** 8n;
const H = 3600;
const E18 = ethers.utils.parseUnits("1", 18);

async function newFeed(usd) {
  return (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, P(usd));
}

/// Jump the clock by `secs` and make every given feed fresh at the new time.
async function advance(secs, feeds) {
  await ethers.provider.send("evm_increaseTime", [secs]);
  await ethers.provider.send("evm_mine", []);
  const t = await now();
  for (const [f, usd] of feeds) await f.pushRound(P(usd), t - 3700);
}

// The DAO emits the cancellation, also when the vote that reached the majority was cast on the GovernanceManager.
const cancelled = (dao, rc) => eventsOf(dao, rc, "PriceFeedProposalCancelled").length > 0;

describe("O-3b: majorities count only eligible Endorsers", function () {
  it("the proven hole is closed: 13 Endorsers below their bar cannot block the 12 who can vote", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, deployer, extraEndorsers } = ctx;
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    for (let i = 1; i <= 13; i++) await sellBelowBar(dao, gov, signers[i], deployer, E18.mul(2)); // 9 INV < bar
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(13);
    const honest = [...signers.slice(14, 20), ...extraEndorsers]; // 12 of the 13 eligible
    let last;
    for (const h of honest) {
      if ((await dao.pendingFeed()) === ethers.constants.AddressZero) break;
      last = await (await gov.connect(h).cancelPriceFeed()).wait();
    }
    expect(cancelled(dao, last)).to.equal(true);
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
  });

  it("a price crash after seating does not take away anyone's cancel vote", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, extraEndorsers, mockFeed } = ctx;
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    await advance(2 * H, [[mockFeed, 100]]); // 11 INV is now worth $1,100
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(26);
    const all = signers.concat(extraEndorsers);
    for (let i = 0; i < 13; i++) await gov.connect(all[i]).cancelPriceFeed();
    expect(await dao.pendingFeed()).to.equal(f.address); // 13 of 26 is not more than half
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(13);
    const rc = await (await gov.connect(all[13]).cancelPriceFeed()).wait();
    expect(cancelled(dao, rc)).to.equal(true);
  });

  it("an Endorser that sells below its INV bar loses its vote and leaves the denominator", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, deployer } = ctx;
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    for (let i = 1; i <= 3; i++) await gov.connect(signers[i]).cancelPriceFeed();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(3);
    await sellBelowBar(dao, gov, signers[2], deployer, E18.mul(2)); // a voter sells
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(2);
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(25);
    await sellBelowBar(dao, gov, signers[20 - 1], deployer, E18.mul(2)); // a non-voter sells
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(24);
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(2);
    await expectError(gov.connect(signers[2]).cancelPriceFeed(), "OnlyEndorser");
    // buying back restores the vote already cast
    await dao.transfer(signers[2].address, E18.mul(2));
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(3);
  });

  it("votes of an Endorser that renounced no longer count", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    await dao.proposePriceFeed((await newFeed(1000)).address);
    await gov.connect(signers[1]).cancelPriceFeed();
    await gov.connect(signers[2]).cancelPriceFeed();
    await gov.connect(signers[2]).renounceEndorserShip();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(1);
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(25);
  });

  it("activatePriceFeed cancels (without reverting) when the counted cancel votes are now a majority", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, deployer, mockFeed, extraEndorsers } = ctx;
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    const all = signers.concat(extraEndorsers);
    for (let i = 1; i <= 13; i++) await gov.connect(all[i]).cancelPriceFeed(); // 13 of 26: no majority yet
    expect(await dao.pendingFeed()).to.equal(f.address);
    await sellBelowBar(dao, gov, all[20], deployer, E18.mul(2)); // a non-voter drops out: 13 of 25
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1000]]);
    const rc = await (await dao.activatePriceFeed()).wait();
    expect(cancelled(dao, rc)).to.equal(true);
    expect(rc.events.some((e) => e.event === "PriceFeedActivated")).to.equal(false);
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
  });

  it("without a counted majority the feed still activates after the delay", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, mockFeed } = ctx;
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    for (let i = 1; i <= 5; i++) await gov.connect(signers[i]).cancelPriceFeed();
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1000]]);
    const rc = await (await dao.activatePriceFeed()).wait();
    expect(rc.events.some((e) => e.event === "PriceFeedActivated")).to.equal(true);
    expect(await dao.pendingFeed()).to.equal(ethers.constants.AddressZero);
  });

  it("E-CEO removal votes need the INV bar", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, deployer } = ctx;
    await sellBelowBar(dao, gov, signers[1], deployer, E18.mul(2));
    await expectError(gov.connect(signers[1]).voteToRemoveCeo(), "OnlyEndorser");
    await gov.connect(signers[2]).voteToRemoveCeo();
  });

  it("gas of the loops with 50 seated Endorsers", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov, signers, extraEndorsers, mockFeed } = ctx;
    const all = signers.concat(extraEndorsers);
    expect(all.length).to.equal(50);
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(50);
    const first = await (await gov.connect(all[1]).cancelPriceFeed()).wait();
    console.log("      cancelPriceFeed gas (50 seated, first vote):", first.gasUsed.toString());
    for (let i = 2; i <= 24; i++) await gov.connect(all[i]).cancelPriceFeed();
    const view = await gov.estimateGas.pendingFeedCancelVotes();
    console.log("      pendingFeedCancelVotes view gas (50 seated):", view.toString());
    const last = await (await gov.connect(all[25]).cancelPriceFeed()).wait();
    console.log("      cancelPriceFeed gas (50 seated, cancelling vote):", last.gasUsed.toString());
    expect(cancelled(dao, last)).to.equal(false); // 25 of 50
    const win = await (await gov.connect(all[26]).cancelPriceFeed()).wait();
    expect(cancelled(dao, win)).to.equal(true);
    expect(win.gasUsed.toNumber()).to.be.lessThan(1_000_000);

    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1000]]); // the cancellation's cooldown
    await dao.proposePriceFeed(f.address);
    await advance(72 * H + 10, [[mockFeed, 1000], [f, 1000]]);
    const act = await (await dao.activatePriceFeed()).wait();
    console.log("      activatePriceFeed gas (50 seated):", act.gasUsed.toString());
    expect(act.gasUsed.toNumber()).to.be.lessThan(1_000_000);
  });
});
