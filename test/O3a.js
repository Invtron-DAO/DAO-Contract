const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, sellBelowBar, expectError, ROLE_ENDORSER, now, increaseTime } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function setPrice(ctx, usd) {
  await ctx.mockFeed.setLatestData(BigInt(usd) * 10n ** 8n, await now());
  await increaseTime(3601); // the TWAP window (1 hour) now holds only the new price
}

async function newCandidate(ctx, tag, inv = "100") {
  const { dao, gov, verify } = ctx;
  const w = new ethers.Wallet(ethers.utils.keccak256(ethers.utils.toUtf8Bytes(tag)), ethers.provider);
  await ethers.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
  await dao.transfer(w.address, E18.mul(inv));
  await dao.connect(w).approve(dao.address, E18.mul(10));
  await verify(w.address, ROLE_ENDORSER);
  await gov.connect(w).registerEndorserCandidate();
  return w;
}

describe("O-3a: the Endorser bar is fixed in INV at seating", function () {
  it("initial Endorsers get a bar of $10,000 at the deployment price", async function () {
    const { dao, gov, signers, deployer } = await deployDaoFixture();
    expect((await gov.endorserBarInv(signers[3].address)).toString()).to.equal(E18.mul(10).toString());
    expect((await gov.endorserBarInv(ethers.Wallet.createRandom().address)).toString()).to.equal("0");
    expect((await gov.endorserBarInv(deployer.address)).toString()).to.equal(E18.mul(10).toString());
  });

  it("a price crash after seating does not take away an Endorser's vote", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    await setPrice(ctx, 100); // 11 INV is now worth $1,100
    expect(await gov.isEligibleEndorser(signers[3].address)).to.equal(true);
    expect((await gov.endorserBarInv(signers[3].address)).toString()).to.equal(E18.mul(10).toString());
  });

  it("an Endorser that sells below its INV bar loses its seat's eligibility", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers, deployer } = ctx;
    await sellBelowBar(dao, gov, signers[3], deployer, E18.mul(2)); // 9 INV < 10 INV
    expect(await gov.isEligibleEndorser(signers[3].address)).to.equal(false);
    await dao.transfer(signers[3].address, E18); // back to 10 INV
    expect(await gov.isEligibleEndorser(signers[3].address)).to.equal(true);
  });

  it("taking a seat still needs $10,000 at the current price, and stores that bar", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov } = ctx;
    const c = await newCandidate(ctx, "o3a-seat");
    const poor = await newCandidate(ctx, "o3a-poor");
    await dao.connect(poor).transfer(ctx.deployer.address, (await dao.balanceOf(poor.address)).sub(E18.mul(15)));
    await setPrice(ctx, 500); // the bar is now 20 INV: poor (15 INV = $7,500) falls short, c does not
    await dao.voteForEndorser(c.address);
    await dao.connect(ctx.signers[3]).voteForEndorser(poor.address);
    await expectError(gov.challengeEndorser(poor.address), "EndorserNotEligible");
    await gov.challengeEndorser(c.address);
    expect((await gov.endorserBarInv(c.address)).toString()).to.equal(E18.mul(20).toString()); // 10000 / 500
    // the price recovers: the bar stays 20 INV
    await setPrice(ctx, 1000);
    expect((await gov.endorserBarInv(c.address)).toString()).to.equal(E18.mul(20).toString());
  });

  it("the bar is cleared when the Endorser renounces or is displaced", async function () {
    const ctx = await deployDaoFixture({ endorserCount: 50 });
    const { dao, gov, signers } = ctx;
    await gov.connect(signers[4]).renounceEndorserShip();
    expect((await gov.endorserBarInv(signers[4].address)).toString()).to.equal("0");
    expect(await gov.isEligibleEndorser(signers[4].address)).to.equal(false);

    // refill to 50, then displace the weakest
    const c = await newCandidate(ctx, "o3a-fill");
    const strong = await newCandidate(ctx, "o3a-strong"); // funded before the deployer's support for c locks it
    await dao.voteForEndorser(c.address);
    await gov.challengeEndorser(c.address);
    await dao.connect(c).voteForEndorser(strong.address); // the deployer's support is locked behind c (H2b)
    const before = await gov.activeEndorserList();
    const rc = await (await gov.challengeEndorser(strong.address)).wait();
    const after = await gov.activeEndorserList();
    const gone = before.find((a) => !after.includes(a));
    expect(gone).to.not.equal(undefined);
    expect((await gov.endorserBarInv(gone)).toString()).to.equal("0");
    expect((await gov.endorserBarInv(strong.address)).toString()).to.equal(E18.mul(10).toString());
  });
});
