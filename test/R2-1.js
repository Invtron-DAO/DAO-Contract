const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, expectError } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const P = (usd) => BigInt(usd) * 10n ** 8n;

async function newFeed(usd) {
  return (await ethers.getContractFactory("MockV3Aggregator")).deploy(8, P(usd));
}

/// Register, support and seat `w` again (it already holds the INV and the identity record).
async function reseat(dao, gov, w) {
  await dao.connect(w).approve(dao.address, E18.mul(10));
  await gov.connect(w).registerEndorserCandidate();
  await dao.voteForEndorser(w.address);
  await gov.challengeEndorser(w.address);
  expect((await gov.endorserCandidates(w.address)).active).to.equal(true);
}

describe("R2-1: a leaver's feed-cancel vote does not return on re-seating", function () {
  it("renouncing clears the cancel vote; seated again, the Endorser may vote anew", async function () {
    const { dao, gov, signers } = await deployDaoFixture({ endorserCount: 6 });
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    await gov.connect(signers[1]).cancelPriceFeed();
    await gov.connect(signers[2]).cancelPriceFeed();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(2);
    await gov.connect(signers[1]).renounceEndorserShip();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(1);
    // seated again while the same proposal is pending: the old vote does not come back
    await reseat(dao, gov, signers[1]);
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(1);
    expect(await dao.pendingFeed()).to.equal(f.address);
    // and it can vote again (a second vote would revert EndorserAlreadyVoted if the flag had survived)
    await gov.connect(signers[1]).cancelPriceFeed();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(2);
    await expectError(gov.connect(signers[1]).cancelPriceFeed(), "EndorserAlreadyVoted");
  });

  it("a displaced Endorser's cancel vote is cleared too", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov, signers, verify } = ctx;
    const weak = signers[1];
    const f = await newFeed(1000);
    await dao.proposePriceFeed(f.address);
    await gov.connect(weak).cancelPriceFeed();
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(1);
    // everyone but `weak` supports the next one in a ring, so `weak` has the least support
    const ring = signers.concat(ctx.extraEndorsers).slice(0, 50).filter((x) => x.address !== weak.address);
    for (let i = 0; i < ring.length; i++) await dao.connect(ring[i]).voteForEndorser(ring[(i + 1) % ring.length].address);
    const c = ethers.Wallet.createRandom().connect(ethers.provider);
    await ethers.provider.send("hardhat_setBalance", [c.address, "0x56BC75E2D63100000"]);
    await dao.transfer(c.address, E18.mul(100));
    await dao.connect(c).approve(dao.address, E18.mul(10));
    await verify(c.address);
    await gov.connect(c).registerEndorserCandidate();
    await dao.voteForEndorser(c.address);
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserCandidates(weak.address)).active).to.equal(false);
    expect((await gov.pendingFeedCancelVotes()).toNumber()).to.equal(0);
  });
});
