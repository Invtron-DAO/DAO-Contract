const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDaoFixture, increaseTime, endorseCeo } = require("./fixtures");

const E18 = ethers.utils.parseUnits("1", 18);

async function elect(ctx, cand, exp) {
  const { dao, gov, signers, extraEndorsers, verify, deployer } = ctx;
  await verify(cand.address, undefined, exp);
  await dao.transfer(cand.address, E18.mul(100));
  await dao.connect(cand).approve(dao.address, E18);
  await gov.connect(cand).applyForCeo();
  const id = (await gov.nextCeoApplicationId()).toNumber() - 1;
  const all = signers.concat(extraEndorsers);
  await endorseCeo(ctx, id);
  await gov.connect(deployer).voteOnCeoByUser(id, true, deployer.address);
  await increaseTime(72 * 3600 + 1);
  await gov.finalizeCeoVote(id);
  return id;
}

describe("L-4b: activation re-checks E-CEO verification", function () {
  it("voids the election when verification lapsed, without reverting", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const a = signers[1];
    const exp = (await ethers.provider.getBlock("latest")).timestamp + 534 * 3600;
    await elect(ctx, a, exp);
    expect(await gov.electedCeo()).to.equal(a.address);
    // O-1: only expiry voids; it passes before the late activation
    await increaseTime(500 * 3600);
    const rc = await (await gov.activateElectedCeo()).wait();
    const ev = rc.events.find((e) => e.event === "ElectedCeoVoided");
    expect(ev.args.ceo).to.equal(a.address);
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
    expect((await gov.electedCeoTimestamp()).toNumber()).to.equal(0);
    expect(await gov.ceoStatus(a.address)).to.equal(0);
    expect(await gov.currentCeo()).to.not.equal(a.address);
    // others may apply, and the same address may re-apply once verified again
    await ctx.mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    const b = signers[2];
    await ctx.verify(b.address);
    await dao.transfer(b.address, E18.mul(100));
    await dao.connect(b).approve(dao.address, E18);
    await gov.connect(b).applyForCeo();
  });

  it("activates normally when still verified", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, signers } = ctx;
    const a = signers[1];
    await elect(ctx, a);
    await increaseTime(40 * 24 * 3600);
    await gov.activateElectedCeo();
    expect(await gov.currentCeo()).to.equal(a.address);
    expect(await gov.ceoStatus(a.address)).to.equal(3);
  });
});
