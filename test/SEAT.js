const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, expectError, ROLE_ENDORSER, now, increaseTime } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);
const MIN_USD = E18.mul(10000).toBigInt(); // $10,000

async function setPrice(ctx, usd) {
  await ctx.mockFeed.setLatestData(BigInt(usd) * 10n ** 8n, await now());
  await increaseTime(3601);
}

async function newCandidate(ctx, tag) {
  const { dao, gov, verify } = ctx;
  const w = new ethers.Wallet(ethers.utils.keccak256(ethers.utils.toUtf8Bytes(tag)), ethers.provider);
  await ethers.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
  await dao.transfer(w.address, E18.mul(100));
  await dao.connect(w).approve(dao.address, E18.mul(10));
  await verify(w.address, ROLE_ENDORSER);
  await gov.connect(w).registerEndorserCandidate();
  return w;
}

// Set `w` to hold exactly `wei` INV (the fixture gives initial Endorsers 11 INV).
async function setBalance(ctx, w, wei) {
  const { dao, gov, deployer } = ctx;
  const bal = await dao.balanceOf(w.address);
  if (bal.gt(wei)) await dao.connect(w).transfer(deployer.address, bal.sub(wei));
  else if (bal.lt(wei)) await dao.transfer(w.address, ethers.BigNumber.from(wei).sub(bal));
}

describe("SEAT: the empty-seat minimum is a USD amount", function () {
  async function setup() {
    const ctx = await deployDaoFixture({ settings: { minSeatSupportUsd: MIN_USD } });
    expect((await ctx.gov.MIN_SEAT_SUPPORT_USD()).toString()).to.equal(MIN_USD.toString());
    // These wallets act as supporters and need to move their whole balance: they give up their seats (and locked bars).
    for (const i of [3, 4, 5]) await ctx.gov.connect(ctx.signers[i]).renounceEndorserShip();
    return ctx;
  }

  it("support worth less than $10,000 cannot take an empty seat; $10,000 can", async function () {
    const ctx = await setup();
    const { dao, gov, signers } = ctx;
    const c = await newCandidate(ctx, "seat-a");
    await setBalance(ctx, signers[3], E18.mul(10).sub(1)); // just under $10,000 at $1,000/INV
    await dao.connect(signers[3]).voteForEndorser(c.address);
    await expectError(gov.challengeEndorser(c.address), "NotEnoughVotes");
    await setBalance(ctx, signers[3], E18.mul(10));
    await dao.connect(signers[3]).voteForEndorser(c.address); // exactly 10 INV = $10,000
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserCandidates(c.address)).active).to.equal(true);
  });

  it("a price drop raises the INV needed", async function () {
    const ctx = await setup();
    const { dao, gov, signers } = ctx;
    const c = await newCandidate(ctx, "seat-b");
    await setBalance(ctx, signers[3], E18.mul(10));
    await dao.connect(signers[3]).voteForEndorser(c.address);
    await setPrice(ctx, 500); // $10,000 now needs 20 INV
    await expectError(gov.challengeEndorser(c.address), "NotEnoughVotes");
    await setBalance(ctx, signers[4], E18.mul(10));
    await dao.connect(signers[4]).voteForEndorser(c.address);
    await dao.connect(signers[5]).voteForEndorser(c.address);
    await gov.challengeEndorser(c.address); // 31 INV of support
    expect((await gov.endorserCandidates(c.address)).active).to.equal(true);
  });

  it("a price rise lowers the INV needed", async function () {
    const ctx = await setup();
    const { dao, gov, signers } = ctx;
    const c = await newCandidate(ctx, "seat-c");
    await setBalance(ctx, signers[3], E18.mul(5));
    await dao.connect(signers[3]).voteForEndorser(c.address);
    await expectError(gov.challengeEndorser(c.address), "NotEnoughVotes"); // $5,000 at $1,000
    await setPrice(ctx, 2000); // 5 INV = $10,000
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserCandidates(c.address)).active).to.equal(true);
  });

  it("a dead feed uses the last accepted price", async function () {
    const ctx = await setup();
    const { dao, gov, signers } = ctx;
    const c = await newCandidate(ctx, "seat-d");
    const d = await newCandidate(ctx, "seat-e");
    await setBalance(ctx, signers[3], E18.mul(10));
    await setBalance(ctx, signers[4], E18.mul(10).sub(1));
    await dao.connect(signers[3]).voteForEndorser(c.address);
    await dao.connect(signers[4]).voteForEndorser(d.address);
    await increaseTime(3 * 24 * 3600); // the feed is now stale
    expect((await dao.lastPrice()).toString()).to.equal((1000n * 10n ** 18n).toString());
    await gov.challengeEndorser(c.address); // 10 INV = $10,000 at the last price
    expect((await gov.endorserCandidates(c.address)).active).to.equal(true);
    await expectError(gov.challengeEndorser(d.address), "NotEnoughVotes");
  });
});
