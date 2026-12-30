const { ethers } = require("hardhat");
const { deployDaoFixture, fundingDetails, castVote, endorseCeo, endorseFunding } = require("./fixtures");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));

// Basic deployment test for INVTRON_DAO

describe("INVTRON_DAO", function () {
  it("mints initial supply to deployer", async function () {
    const { dao, gov, fundingMgr, deployer } = await deployDaoFixture();
    const totalSupply = await dao.totalSupply();
    const expected = ethers.utils.parseUnits("1000000000", 18);
    expect(totalSupply.toString()).to.equal(expected.toString());
    // Every initial Endorser except the deployer holds 11 INV (M-7: eligibility needs $10,000 of INV)
    const toEndorsers = ethers.utils.parseUnits("11", 18).mul(25);
    expect((await dao.balanceOf(deployer.address)).toString()).to.equal(expected.sub(toEndorsers).toString());
  });

  it("prevents applying when a CEO is already elected", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers, extraEndorsers } = ctx;
    const candidate = signers[1];
    await verify(candidate.address);
    await dao.transfer(candidate.address, ethers.utils.parseUnits("100", 18));
    const otherCandidate = signers[2];
    await verify(otherCandidate.address);
    await dao.transfer(otherCandidate.address, ethers.utils.parseUnits("100", 18));

    await dao.connect(candidate).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(candidate).applyForCeo();

    const allEndorsers = signers.concat(extraEndorsers);
    await endorseCeo(ctx, 1);
    await gov.connect(deployer).voteOnCeoByUser(1, true, deployer.address);

    await ethers.provider.send("evm_increaseTime", [72 * 3600 + 1]);
    await ethers.provider.send("evm_mine");

    await gov.finalizeCeoVote(1);

    await dao.connect(otherCandidate).approve(dao.address, ethers.utils.parseUnits("1", 18));

    await expect(gov.connect(otherCandidate).applyForCeo()).to.be.rejected;
  });

  it("allows anyone to activate elected CEO after delay", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers, extraEndorsers } = ctx;
    const candidate = signers[1];
    await verify(candidate.address);
    await dao.transfer(candidate.address, ethers.utils.parseUnits("100", 18));

    await dao.connect(candidate).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(candidate).applyForCeo();

    const allEndorsers = signers.concat(extraEndorsers);
    await endorseCeo(ctx, 1);
    await gov.connect(deployer).voteOnCeoByUser(1, true, deployer.address);

    await ethers.provider.send("evm_increaseTime", [72 * 3600 + 1]);
    await ethers.provider.send("evm_mine");

    await gov.finalizeCeoVote(1);

    await ethers.provider.send("evm_increaseTime", [360 * 3600 + 1]);
    await ethers.provider.send("evm_mine");

    await gov.activateElectedCeo();

    expect(await gov.currentCeo()).to.equal(candidate.address);
    expect(await gov.ceoStatus(candidate.address)).to.equal(3);
    expect(await gov.ceoStatus(deployer.address)).to.equal(0);
    expect(await gov.electedCeo()).to.equal(ethers.constants.AddressZero);
  });

  it("supports voting delegation via signature", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers, extraEndorsers } = ctx;
    const delegator = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: delegator.address, value: ethers.utils.parseEther("1") });
    const delegatee = signers[2];

    await verify(delegator.address);
    await dao.transfer(delegator.address, ethers.utils.parseUnits("500", 18));

    await dao.connect(deployer).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await dao.connect(deployer).approve(fundingMgr.address, ethers.utils.parseUnits("1", 18));
    await fundingMgr.connect(deployer).createFundingRequest(fundingDetails({
      projectName: "Proj",
      softCapAmount: 1000 * 1e6,
      hardCapAmount: 2000 * 1e6,
      valuation: 20000 * 1e6,
      country: "US",
      websiteUrl: "https://example.com",
      shortDescription: "desc",
      companyRegistrationUrl: "https://example.com/reg",
      agreementHash: ethers.utils.id("agreement")
    }));

    const allEndorsers = signers.concat(extraEndorsers);
    await endorseFunding(ctx, 0);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const nonce = await dao.nonces(delegator.address);
    const latest = await ethers.provider.getBlock('latest');
    const deadline = latest.timestamp + 3600;
    const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
    const types = { DelegateVP: [
      { name: "delegatee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }
    ]};
    const signature = await delegator._signTypedData(domain, types, { delegatee: delegatee.address, nonce, deadline });
    const { v, r, s } = ethers.utils.splitSignature(signature);
    await dao.connect(delegatee).delegateVPbySig(delegatee.address, nonce, deadline, v, r, s);

    await castVote(fundingMgr, delegatee, 0, delegator.address, true);
    const unlock = await dao.tokenUnlockTimeForFundingVote(delegator.address);
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    expect(unlock.toNumber()).to.be.gt(now);
  });

  it("enforces snapshot-based transfer lock and clears after unlock", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers } = ctx;
    const voter = signers[2];
    const candidate1 = signers[3];
    const candidate2 = signers[4];
    const recipient = signers[5];
    // Send back the 11 INV every initial Endorser starts with, so the balances below are the ones transferred in the test
    await gov.connect(voter).renounceEndorserShip(); // frees the locked bar
    await dao.connect(voter).transfer(deployer.address, ethers.utils.parseUnits("11", 18));

    // Setup two CEO applications
    await verify(candidate1.address);
    await dao.transfer(candidate1.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(candidate1).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(candidate1).applyForCeo();
    await endorseCeo(ctx, 1);

    // The second application stays Pending until the first election is finalised (RV09 M2)
    await verify(candidate2.address);
    await dao.transfer(candidate2.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(candidate2).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(candidate2).applyForCeo();

    // Fund voter (self-delegated by default)
    await dao.transfer(voter.address, ethers.utils.parseUnits("100", 18));

    // First vote locks current balance (against, so that the second application stays open)
    await gov.connect(voter).voteOnCeoByUser(1, false, voter.address);
    expect((await dao.lockedBalanceForCeoVote(voter.address)).toString()).to.equal(
      ethers.utils.parseUnits("100", 18).toString()
    );

    // Cannot transfer locked portion
    await expect(
      dao.connect(voter).transfer(recipient.address, ethers.utils.parseUnits("100", 18))
    ).to.be.rejected;

    // Receive additional tokens; only excess is spendable
    await dao.transfer(voter.address, ethers.utils.parseUnits("20", 18));
    await expect(
      dao.connect(voter).transfer(recipient.address, ethers.utils.parseUnits("21", 18))
    ).to.be.rejected;
    await dao.connect(voter).transfer(recipient.address, ethers.utils.parseUnits("20", 18));

    // The first lock does not bar a ballot in the next election; the lock then covers the whole balance
    await dao.transfer(voter.address, ethers.utils.parseUnits("50", 18));
    await ethers.provider.send("evm_increaseTime", [72 * 3600]);
    await ethers.provider.send("evm_mine");
    await gov.finalizeCeoVote(1);
    await endorseCeo(ctx, 2);
    await gov.connect(voter).voteOnCeoByUser(2, true, voter.address);
    expect((await dao.lockedBalanceForCeoVote(voter.address)).toString()).to.equal(
      ethers.utils.parseUnits("150", 18).toString()
    );
    await expect(
      dao.connect(voter).transfer(recipient.address, ethers.utils.parseUnits("1", 18))
    ).to.be.rejected;

    // After unlock full balance is transferable and requirement clears
    await ethers.provider.send("evm_increaseTime", [96 * 3600 + 1]);
    await ethers.provider.send("evm_mine");

    await dao.connect(voter).transfer(recipient.address, ethers.utils.parseUnits("150", 18));
    // Locks are now cleared lazily; user must call unlockYourTokens to clear requirement
    await dao.connect(voter).unlockYourTokens();
    expect((await dao.lockedBalanceForCeoVote(voter.address)).toString()).to.equal("0");
  });

  it("can vote on a later CEO application once the earlier lock expired", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, mockFeed, verify, deployer, signers } = ctx;
    const [c1, c2] = [signers[3], signers[4]];
    const voter = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: voter.address, value: ethers.utils.parseEther("1") });
    await dao.transfer(voter.address, ethers.utils.parseUnits("100", 18));

    await verify(c1.address);
    await dao.transfer(c1.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(c1).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(c1).applyForCeo();
    await endorseCeo(ctx, 1);
    await gov.connect(voter).voteOnCeoByUser(1, false, voter.address);
    expect(ethers.utils.formatUnits(await dao.lockedBalanceForCeoVote(voter.address))).to.equal("100.0");

    // 97 hours later (past the latest close of the first election), a second application opens; the old lock must
    // not block or add to the new one
    await ethers.provider.send("evm_increaseTime", [97 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await gov.finalizeCeoVote(1);
    await mockFeed.setLatestData(1000n * 10n ** 8n, (await ethers.provider.getBlock("latest")).timestamp);
    await verify(c2.address);
    await dao.transfer(c2.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(c2).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(c2).applyForCeo();
    await endorseCeo(ctx, 2);
    await gov.connect(voter).voteOnCeoByUser(2, true, voter.address);
    expect(ethers.utils.formatUnits(await dao.lockedBalanceForCeoVote(voter.address))).to.equal("100.0");
  });

  it("blocks proxy delegation while locked", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers } = ctx;
    const voter = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: voter.address, value: ethers.utils.parseEther("1") });
    const candidate = signers[3];
    const delegatee = signers[4];

    await verify(candidate.address);
    await dao.transfer(candidate.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(candidate).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await gov.connect(candidate).applyForCeo();
    await endorseCeo(ctx, 1);

    await verify(voter.address);
    await dao.transfer(voter.address, ethers.utils.parseUnits("100", 18));
    await gov.connect(voter).voteOnCeoByUser(1, true, voter.address);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    let nonce = await dao.nonces(voter.address);
    let latest = await ethers.provider.getBlock('latest');
    let expiry = latest.timestamp + 10000;
    const domain = { name: "INVTRON", version: "1", chainId, verifyingContract: dao.address };
    const typesDelegateVP = { DelegateVP: [
      { name: "delegatee", type: "address" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" }
    ]};
    nonce = await dao.nonces(voter.address);
    latest = await ethers.provider.getBlock('latest');
    let deadline = latest.timestamp + 10000;
    let sig = await voter._signTypedData(domain, typesDelegateVP, { delegatee: delegatee.address, nonce, deadline });
    let { v, r, s } = ethers.utils.splitSignature(sig);
    await expect(
      dao.connect(delegatee).delegateVPbySig(delegatee.address, nonce, deadline, v, r, s)
    ).to.be.rejected;

    await ethers.provider.send("evm_increaseTime", [96 * 3600 + 1]);
    await ethers.provider.send("evm_mine");

    nonce = await dao.nonces(voter.address);
    latest = await ethers.provider.getBlock('latest');
    deadline = latest.timestamp + 10000;
    sig = await voter._signTypedData(domain, typesDelegateVP, { delegatee: delegatee.address, nonce, deadline });
    ({ v, r, s } = ethers.utils.splitSignature(sig));
    await dao.connect(delegatee).delegateVPbySig(delegatee.address, nonce, deadline, v, r, s);
  });

  it("locks the whole counted balance for funding requests (H-6)", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers, extraEndorsers } = ctx;
    const voter = signers[1];
    await verify(voter.address);
    await gov.connect(voter).renounceEndorserShip(); // frees the locked bar
    await dao.connect(voter).transfer(deployer.address, ethers.utils.parseUnits("11", 18)); // the Endorser starting balance
    await dao.transfer(voter.address, ethers.utils.parseUnits("1000", 18));

    await dao.connect(deployer).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await dao.connect(deployer).approve(fundingMgr.address, ethers.utils.parseUnits("1", 18));
    await fundingMgr.connect(deployer).createFundingRequest(fundingDetails({
      projectName: "CapTest",
      softCapAmount: 100 * 1e6,
      hardCapAmount: 200 * 1e6,
      valuation: 2000 * 1e6,
      country: "US",
      websiteUrl: "https://example.com",
      shortDescription: "desc",
      companyRegistrationUrl: "https://example.com/reg",
      agreementHash: ethers.utils.id("agreement")
    }));

    const allEndorsers = signers.concat(extraEndorsers);
    await endorseFunding(ctx, 0);

    await castVote(fundingMgr, voter, 0, voter.address, true);

    // The vote value is capped at 10% of the $100 soft cap, but the whole 1000 INV counted is locked.
    const locked = await dao.lockedBalanceForFundingVote(voter.address);
    expect(locked.toString()).to.equal(ethers.utils.parseUnits("1000", 18).toString());
  });

  it("keeps full voting power while locked but blocks transfer of the locked part", async function () {
    const ctx = await deployDaoFixture();
    const { dao, gov, fundingMgr, whitelist, verify, deployer, signers, extraEndorsers } = ctx;
    const voter = signers[1];
    await verify(voter.address);
    await dao.transfer(voter.address, ethers.utils.parseUnits("1000", 18));

    await dao.connect(deployer).approve(dao.address, ethers.utils.parseUnits("1", 18));
    await dao.connect(deployer).approve(fundingMgr.address, ethers.utils.parseUnits("1", 18));
    await fundingMgr.connect(deployer).createFundingRequest(fundingDetails({
      projectName: "LockTest",
      softCapAmount: 100 * 1e6,
      hardCapAmount: 200 * 1e6,
      valuation: 2000 * 1e6,
      country: "US",
      websiteUrl: "https://example.com",
      shortDescription: "desc",
      companyRegistrationUrl: "https://example.com/reg",
      agreementHash: ethers.utils.id("agreement"),
    }));

    const allEndorsers = signers.concat(extraEndorsers);
    await endorseFunding(ctx, 0);

    await castVote(fundingMgr, voter, 0, voter.address, true);

    const bal = await dao.balanceOf(voter.address);
    const locked = await dao.lockedBalanceForFundingVote(voter.address);
    expect(locked.gt(0)).to.equal(true);
    expect((await dao.getVotes(voter.address)).toString()).to.equal(bal.toString());
    await expect(
      dao.connect(voter).transfer(deployer.address, bal.sub(locked).add(1))
    ).to.be.rejected;

    const lockDur = await dao.TOKEN_LOCK_DURATION();
    // a funding lock runs to the voting deadline plus the 24h extension allowance (at most 96h)
    await ethers.provider.send("evm_increaseTime", [lockDur.toNumber() + 24 * 3600]);
    await ethers.provider.send("evm_mine", []);
    await dao.connect(voter).unlockYourTokens();
    expect((await dao.lockedBalanceForFundingVote(voter.address)).toString()).to.equal("0");
    expect((await dao.getVotes(voter.address)).toString()).to.equal(bal.toString());
  });
});
