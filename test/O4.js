const { ethers } = require("hardhat");
const { expect } = require("chai");
const { deployDaoFixture, sellBelowBar, expectError, now } = require("./fixtures");

const ZERO = ethers.constants.AddressZero;
const E18 = ethers.utils.parseUnits("1", 18);

describe("O-4: E-CEO removal needs a majority of eligible Endorsers and a minimum", function () {
  it("with 26 eligible Endorsers 13 votes do not remove and 14 do", async function () {
    const { dao, gov, deployer, signers, extraEndorsers } = await deployDaoFixture();
    const all = signers.concat(extraEndorsers);
    for (let i = 1; i <= 13; i++) await gov.connect(all[i]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(deployer.address);
    await expectError(gov.enactCeoRemoval(), "RemovalNotReached");
    const rc = await (await gov.connect(all[14]).voteToRemoveCeo()).wait();
    expect(rc.events.find((e) => e.event === "CeoRemoved").args.votes.toNumber()).to.equal(14);
    expect(await gov.currentCeo()).to.equal(ZERO);
  });

  it("the minimum holds even when a majority is smaller", async function () {
    // 5 Endorsers: a majority is 3, but at least 4 votes are required
    const { dao, gov, deployer, signers } = await deployDaoFixture({ endorserCount: 5, settings: { ceoRemovalVotes: 4 } });
    for (let i = 1; i <= 3; i++) await gov.connect(signers[i]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(deployer.address);
    await gov.connect(signers[4]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(ZERO);
  });

  it("votes of Endorsers below their bar do not count, and they leave the denominator", async function () {
    const { dao, gov, deployer, signers } = await deployDaoFixture({ endorserCount: 5 });
    // 3 votes first, then the three voters drop below their bar: they no longer count
    await gov.connect(signers[1]).voteToRemoveCeo();
    await gov.connect(signers[2]).voteToRemoveCeo();
    await sellBelowBar(dao, gov, signers[1], deployer, E18.mul(2));
    await sellBelowBar(dao, gov, signers[2], deployer, E18.mul(2));
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(0);
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(3);
    await expectError(gov.connect(signers[1]).voteToRemoveCeo(), "OnlyEndorser");
    await gov.connect(signers[3]).voteToRemoveCeo();
    await gov.connect(signers[4]).voteToRemoveCeo();
    expect(await gov.currentCeo()).to.equal(deployer.address); // 2 counted votes: below the minimum of 3
    expect((await gov.ceoRemovalVotesCounted()).toNumber()).to.equal(2);
  });

  it("enactCeoRemoval carries out a removal after the eligible count falls", async function () {
    const f = await deployDaoFixture({ endorserCount: 6 });
    const { dao, gov, deployer, signers } = f;
    for (let i = 1; i <= 3; i++) await gov.connect(signers[i]).voteToRemoveCeo(); // 3 of 6: not more than half
    expect(await gov.currentCeo()).to.equal(deployer.address);
    await expectError(gov.enactCeoRemoval(), "RemovalNotReached");
    // one non-voter falls below its bar: 3 of 5 eligible is more than half, but nobody has voted again
    await sellBelowBar(dao, gov, signers[4], deployer, E18.mul(2));
    expect((await gov.eligibleEndorserCount()).toNumber()).to.equal(5);
    const rc = await (await gov.connect(signers[9]).enactCeoRemoval()).wait();
    expect(rc.events.some((e) => e.event === "CeoRemoved")).to.equal(true);
    expect(await gov.currentCeo()).to.equal(ZERO);
    await expectError(gov.enactCeoRemoval(), "NoCeo");
  });
});
