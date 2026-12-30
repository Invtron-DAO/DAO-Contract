const { ethers, artifacts } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const {
  ROLE_FOUNDER,
  ROLE_ENDORSER,
  ROLE_CEO,
  ROLE_ALL,
  YEAR,
  now,
  increaseTime,
  makeCommitment,
  fundingDetails,
  deployDaoFixture,
  expectError,
} = require("./fixtures");

describe("Identity verification (RV09 §1)", function () {
  it("no function or event accepts or returns personal data", async function () {
    // Company fields of FundingDetails stay on-chain (not protected personal data under the FADP).
    const allowedFields = new Set([
      "projectName",
      "country",
      "websiteUrl",
      "shortDescription",
      "companyRegistrationUrl",
    ]);
    // Token metadata and the EIP-712 domain.
    const allowedFunctions = new Set(["name", "symbol", "eip712Domain"]);

    const offenders = [];
    function scan(contract, item, params, path) {
      for (const p of params ?? []) {
        const here = `${path}.${p.name || "?"}`;
        if (p.type.startsWith("string") && !allowedFields.has(p.name) && !allowedFunctions.has(item.name)) {
          offenders.push(`${contract}:${item.type}:${here}`);
        }
        if (p.components) scan(contract, item, p.components, here);
      }
    }
    for (const name of ["WhitelistManager", "FundingManagerContract", "INVTRON_DAO", "InvUsdToken"]) {
      const { abi } = await artifacts.readArtifact(name);
      for (const item of abi) {
        if (item.type !== "function" && item.type !== "event") continue;
        scan(name, item, item.inputs, `${item.name}(in)`);
        scan(name, item, item.outputs, `${item.name}(out)`);
      }
    }
    expect(offenders).to.deep.equal([]);
  });

  it("isVerified respects roles and expiry", async function () {
    const { whitelist, signers } = await deployDaoFixture();
    const user = signers[5].address;
    const exp = (await now()) + 1000;
    await whitelist.recordVerification(user, ROLE_ENDORSER, exp, makeCommitment());

    expect(await whitelist.isVerified(user, ROLE_ENDORSER)).to.equal(true);
    expect(await whitelist.isVerified(user, ROLE_FOUNDER)).to.equal(false);
    expect(await whitelist.isVerified(user, ROLE_CEO)).to.equal(false);
    expect(await whitelist.isVerified(user, 0)).to.equal(false);

    const v = await whitelist.getVerification(user);
    expect(v.roles).to.equal(ROLE_ENDORSER);
    expect(v.expiresAt.toNumber()).to.equal(exp);

    // Verified up to expiresAt - 1, not at expiresAt
    await ethers.provider.send("evm_setNextBlockTimestamp", [exp - 1]);
    await ethers.provider.send("evm_mine", []);
    expect(await whitelist.isVerified(user, ROLE_ENDORSER)).to.equal(true);
    await ethers.provider.send("evm_mine", []);
    expect(await whitelist.isVerified(user, ROLE_ENDORSER)).to.equal(false);
  });

  it("a renewal overwrites the record", async function () {
    const { whitelist, signers } = await deployDaoFixture();
    const user = signers[5].address;
    await whitelist.recordVerification(user, ROLE_FOUNDER, (await now()) + 100, makeCommitment("a"));
    const c2 = makeCommitment("b");
    await whitelist.recordVerification(user, ROLE_FOUNDER | ROLE_CEO, (await now()) + YEAR, c2);
    const v = await whitelist.getVerification(user);
    expect(v.roles).to.equal(ROLE_FOUNDER | ROLE_CEO);
    expect(v.commitment).to.equal(c2);
    await increaseTime(200);
    expect(await whitelist.isVerified(user, ROLE_CEO)).to.equal(true);
  });

  it("rejects invalid verification inputs", async function () {
    const { whitelist, signers } = await deployDaoFixture({ endorserCount: 3 });
    const user = signers[5].address;
    const exp = (await now()) + YEAR;
    const c = makeCommitment();
    await expectError(whitelist.recordVerification(ethers.constants.AddressZero, 1, exp, c), "InvalidAddress");
    await expectError(whitelist.recordVerification(user, 0, exp, c), "InvalidRoles");
    await expectError(whitelist.recordVerification(user, 8, exp, c), "InvalidRoles");
    await expectError(whitelist.recordVerification(user, 1, await now(), c), "InvalidExpiry");
    await expectError(whitelist.recordVerification(user, 1, exp, ethers.constants.HashZero), "ZeroHash");
    await expectError(whitelist.revokeVerification(user), "NotVerified");
  });

  it("only the E-CEO can set verifiers and access loggers", async function () {
    const { whitelist, signers } = await deployDaoFixture();
    const [, other, platform] = signers;
    await expectError(whitelist.connect(other).setVerifier(platform.address, true), "OnlyCeo");
    await expectError(whitelist.connect(other).setAccessLogger(platform.address, true), "OnlyCeo");

    await whitelist.setVerifier(platform.address, true);
    await whitelist.setAccessLogger(platform.address, true);
    expect(await whitelist.isVerifier(platform.address)).to.equal(true);
    expect(await whitelist.isAccessLogger(platform.address)).to.equal(true);

    // A verifier cannot appoint other verifiers
    await expectError(whitelist.connect(platform).setVerifier(other.address, true), "OnlyCeo");

    await whitelist.setVerifier(platform.address, false);
    expect(await whitelist.isVerifier(platform.address)).to.equal(false);
  });

  it("verifiers can record and revoke; others cannot", async function () {
    const { whitelist, signers } = await deployDaoFixture({ endorserCount: 3 });
    const [, other, platform, user] = signers;
    const exp = (await now()) + YEAR;
    await expectError(
      whitelist.connect(other).recordVerification(user.address, ROLE_FOUNDER, exp, makeCommitment()),
      "OnlyVerifier"
    );
    await whitelist.setVerifier(platform.address, true);
    await whitelist.connect(platform).recordVerification(user.address, ROLE_FOUNDER, exp, makeCommitment());
    expect((await whitelist.getVerification(user.address)).verifier).to.equal(platform.address);

    await expectError(whitelist.connect(other).revokeVerification(user.address), "OnlyVerifier");
    await whitelist.connect(platform).revokeVerification(user.address);
    expect(await whitelist.isVerified(user.address, ROLE_FOUNDER)).to.equal(false);
  });

  it("revokeVerification blocks funding requests, Endorser candidacy and E-CEO applications", async function () {
    const { dao, gov, fundingMgr, whitelist, signers, verify } = await deployDaoFixture({ endorserCount: 3 });
    const user = signers[5];
    await dao.transfer(user.address, ethers.utils.parseUnits("100", 18)); // $100,000 at $1,000
    await dao.connect(user).approve(dao.address, ethers.utils.parseUnits("10", 18));
    await dao.connect(user).approve(fundingMgr.address, ethers.utils.parseUnits("10", 18));

    // Never verified
    await expectError(fundingMgr.connect(user).createFundingRequest(fundingDetails()), "NotVerified");
    await expectError(gov.connect(user).registerEndorserCandidate(), "NotVerified");
    await expectError(gov.connect(user).applyForCeo(), "NotVerified");

    // Verified, then revoked
    await verify(user.address, ROLE_ALL);
    await whitelist.revokeVerification(user.address);
    await increaseTime(72 * 3600); // the record carries the E-CEO role, so the E-CEO's revocation is delayed (RV09 M4)
    await expectError(fundingMgr.connect(user).createFundingRequest(fundingDetails()), "NotVerified");
    await expectError(gov.connect(user).registerEndorserCandidate(), "NotVerified");
    await expectError(gov.connect(user).applyForCeo(), "NotVerified");
  });

  it("each action requires its own role", async function () {
    const { dao, gov, fundingMgr, signers, verify, deployer } = await deployDaoFixture();
    const [, , , founder, , ceo] = signers;
    // Every hardhat signer is an initial Endorser, so use a fresh wallet for the candidate.
    const endorser = ethers.Wallet.createRandom().connect(ethers.provider);
    await deployer.sendTransaction({ to: endorser.address, value: ethers.utils.parseEther("1") });
    for (const u of [founder, endorser, ceo]) {
      await dao.transfer(u.address, ethers.utils.parseUnits("100", 18));
      await dao.connect(u).approve(dao.address, ethers.utils.parseUnits("10", 18));
      await dao.connect(u).approve(fundingMgr.address, ethers.utils.parseUnits("10", 18));
    }
    await verify(founder.address, ROLE_FOUNDER);
    await verify(endorser.address, ROLE_ENDORSER);
    await verify(ceo.address, ROLE_CEO);

    await fundingMgr.connect(founder).createFundingRequest(fundingDetails());
    await expectError(gov.connect(founder).registerEndorserCandidate(), "NotVerified");
    await expectError(gov.connect(founder).applyForCeo(), "NotVerified");

    await gov.connect(endorser).registerEndorserCandidate();
    expect((await gov.endorserCandidates(endorser.address)).registered).to.equal(true);
    await expectError(fundingMgr.connect(endorser).createFundingRequest(fundingDetails()), "NotVerified");

    await gov.connect(ceo).applyForCeo();
    await expectError(fundingMgr.connect(ceo).createFundingRequest(fundingDetails()), "NotVerified");
  });

  it("expired verification blocks new entries", async function () {
    const { dao, gov, fundingMgr, signers, verify } = await deployDaoFixture();
    const user = signers[5];
    await dao.transfer(user.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(user).approve(fundingMgr.address, ethers.utils.parseUnits("10", 18));
    await verify(user.address, ROLE_FOUNDER, (await now()) + 100);
    await increaseTime(101);
    await expectError(fundingMgr.connect(user).createFundingRequest(fundingDetails()), "NotVerified");
  });

  it("profiles: candidates only; revoke clears the profile", async function () {
    const { whitelist, signers, verify } = await deployDaoFixture();
    const [, , , founder, candidate] = signers;
    const h = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("profile v1"));

    await verify(founder.address, ROLE_FOUNDER);
    await expectError(whitelist.connect(founder).setProfile(h), "NotCandidate");

    await verify(candidate.address, ROLE_ENDORSER);
    await expectError(whitelist.connect(candidate).setProfile(ethers.constants.HashZero), "ZeroHash");
    await expect(whitelist.connect(candidate).setProfile(h)).to.be.fulfilled;
    expect(await whitelist.profileHash(candidate.address)).to.equal(h);

    await whitelist.connect(candidate).clearProfile();
    expect(await whitelist.profileHash(candidate.address)).to.equal(ethers.constants.HashZero);

    await whitelist.connect(candidate).setProfile(h);
    const tx = await whitelist.revokeVerification(candidate.address);
    const rc = await tx.wait();
    const cleared = rc.events.find((e) => e.event === "ProfileSet");
    expect(cleared.args.profileHash).to.equal(ethers.constants.HashZero);
    expect(await whitelist.profileHash(candidate.address)).to.equal(ethers.constants.HashZero);
  });

  it("access log: logger only, once per request", async function () {
    const { whitelist, signers, dao, gov, fundingMgr, verify } = await deployDaoFixture();
    const [, other, logger, , , founder] = signers;
    await dao.transfer(founder.address, ethers.utils.parseUnits("100", 18));
    await dao.connect(founder).approve(dao.address, ethers.utils.parseUnits("10", 18));
    await dao.connect(founder).approve(fundingMgr.address, ethers.utils.parseUnits("10", 18));
    await verify(founder.address, ROLE_FOUNDER);
    await fundingMgr.connect(founder).createFundingRequest(fundingDetails());
    const root = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("root"));
    await expectError(whitelist.connect(other).anchorAccessLog(0, root), "OnlyAccessLogger");

    await whitelist.setAccessLogger(logger.address, true);
    await expectError(whitelist.connect(logger).anchorAccessLog(0, ethers.constants.HashZero), "ZeroHash");
    await whitelist.connect(logger).anchorAccessLog(0, root);
    expect(await whitelist.accessLogRoot(0)).to.equal(root);

    const other2 = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("other"));
    await expectError(whitelist.connect(logger).anchorAccessLog(0, other2), "AccessLogAlreadyAnchored");
  });
});
