const { ethers } = require("hardhat");
const chai = require("chai");
const { expect } = chai;
chai.use(require("chai-as-promised"));
const { ROLE_FOUNDER, ROLE_ENDORSER, YEAR, now, makeCommitment, deployDaoFixture, expectError, increaseTime } = require("./fixtures");

describe("M-9 identity registry hardening", function () {
  it("removing a verifier ends the records it made; E-CEO records stay", async function () {
    const { whitelist, signers } = await deployDaoFixture({ endorserCount: 3 });
    const [, , v1, a, b] = signers;
    await whitelist.setVerifier(v1.address, true);
    const exp = (await now()) + YEAR;
    await whitelist.connect(v1).recordVerification(a.address, ROLE_FOUNDER, exp, makeCommitment("a"));
    await whitelist.recordVerification(b.address, ROLE_FOUNDER, exp, makeCommitment("b")); // E-CEO record
    expect(await whitelist.isVerified(a.address, ROLE_FOUNDER)).to.equal(true);

    await whitelist.setVerifier(v1.address, false);
    expect(await whitelist.verifierEpoch(v1.address)).to.equal(1);
    expect(await whitelist.isVerified(a.address, ROLE_FOUNDER)).to.equal(false);
    expect(await whitelist.isVerified(b.address, ROLE_FOUNDER)).to.equal(true);

    // Re-appointing does not revive the old record
    await whitelist.setVerifier(v1.address, true);
    expect(await whitelist.isVerified(a.address, ROLE_FOUNDER)).to.equal(false);
    await whitelist.connect(v1).recordVerification(a.address, ROLE_FOUNDER, exp, makeCommitment("a2"));
    expect(await whitelist.isVerified(a.address, ROLE_FOUNDER)).to.equal(true);
  });

  it("expiry is at most 2 years ahead", async function () {
    const { whitelist, signers } = await deployDaoFixture();
    const u = signers[5].address;
    const t = await now();
    await expectError(whitelist.recordVerification(u, 1, t + 2 * YEAR + 1000, makeCommitment()), "InvalidExpiry");
    await whitelist.recordVerification(u, 1, t + 2 * YEAR - 1000, makeCommitment());
  });

  it("only the recording verifier or the E-CEO may overwrite or revoke", async function () {
    const { whitelist, signers } = await deployDaoFixture({ endorserCount: 3 });
    const [, , v1, v2, u] = signers;
    await whitelist.setVerifier(v1.address, true);
    await whitelist.setVerifier(v2.address, true);
    const exp = (await now()) + YEAR;
    await whitelist.connect(v1).recordVerification(u.address, ROLE_FOUNDER, exp, makeCommitment("1"));
    await expectError(whitelist.connect(v2).recordVerification(u.address, ROLE_ENDORSER, exp, makeCommitment("2")), "OnlyRecorder");
    await expectError(whitelist.connect(v2).revokeVerification(u.address), "OnlyRecorder");
    await whitelist.connect(v1).recordVerification(u.address, ROLE_ENDORSER, exp, makeCommitment("3"));
    await whitelist.recordVerification(u.address, ROLE_FOUNDER, exp, makeCommitment("4")); // E-CEO overwrites
    await expectError(whitelist.connect(v1).revokeVerification(u.address), "OnlyRecorder");
    await whitelist.revokeVerification(u.address);
  });

  it("another verifier may replace a record that no longer counts", async function () {
    const { whitelist, signers } = await deployDaoFixture({ endorserCount: 3 });
    const [, , v1, v2, u] = signers;
    await whitelist.setVerifier(v1.address, true);
    await whitelist.setVerifier(v2.address, true);
    const exp = (await now()) + YEAR;
    await whitelist.connect(v1).recordVerification(u.address, ROLE_FOUNDER, exp, makeCommitment("1"));
    await whitelist.setVerifier(v1.address, false);
    await whitelist.connect(v2).recordVerification(u.address, ROLE_FOUNDER, exp, makeCommitment("2"));
    expect(await whitelist.isVerified(u.address, ROLE_FOUNDER)).to.equal(true);
  });

  it("access log only for existing funding requests", async function () {
    const { whitelist, signers } = await deployDaoFixture();
    const logger = signers[2];
    await whitelist.setAccessLogger(logger.address, true);
    const root = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("r"));
    await expectError(whitelist.connect(logger).anchorAccessLog(0, root), "InvalidFundingId");
    await expectError(whitelist.connect(logger).anchorAccessLog(999999, root), "InvalidFundingId");
  });
});
