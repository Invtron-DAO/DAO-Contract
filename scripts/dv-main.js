const { ethers, run, network, artifacts } = require("hardhat");
const { addressInfo, assertBuybackPool, assertBuybackWiring, assertAttachable, assertFeedPrice, assertVerifiersAppointed, validateAddress, assertGovernanceWiring, assertReceipt, assertSameAddress, mainnetSettings, describeSettings, isMockFeed } = require("./lib/deploy-checks");
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

// Mainnet deployment: WhitelistManager, InvUsdToken, FundingManagerContract, GovernanceManager, BuybackManager and
// INVTRON_DAO, their wiring, the verifiers and the initial Endorsers' verification. Settings come from constructor.env; the rules they
// must meet are in lib/deploy-checks.js and README.md.

// Load constructor arguments from constructor.env
dotenv.config({ path: ".env" });
dotenv.config({ path: "constructor.env", override: true });

async function main() {
  if (network.name !== "mainnet") {
    throw new Error("dv-main.js deploys only to mainnet");
  }
  const [deployer] = await ethers.getSigners();
  console.log("Deploying with address:", deployer.address);

  // Parse and validate every setting before anything is broadcast.
  const parsed = mainnetSettings(process.env, deployer.address);
  const { priceFeedAddress, initialCeo, initialEndorsers, treasuryOwner, stablecoin, uniswapV2Factory, verifiers, accessLoggers, fundingConfig, daoConfig, governanceConfig, nonVotingWallets } = parsed;
  console.log("Validated mainnet settings:\n" + describeSettings(parsed));
  if (await isMockFeed(ethers.provider, priceFeedAddress, artifacts)) {
    throw new Error("_priceFeedAddress is the test MockV3Aggregator; use the Chainlink INV/USD feed");
  }
  const feed = await assertFeedPrice(ethers.provider, priceFeedAddress, parsed.settings.minValidPrice, parsed.settings.maxPriceAge);
  console.log(`Price feed: ${feed.description}, now ${ethers.utils.formatEther(feed.price)} USD`);
  await assertBuybackPool(ethers.provider, stablecoin, uniswapV2Factory);
  // _swapContract removed from constructor

  const CONFIRMATIONS = parseInt(process.env.DEPLOY_CONFIRMATIONS || "1", 10);
  const DEPLOY_TIMEOUT = parseInt(
    process.env.DEPLOY_TX_TIMEOUT_MS || "600000",
    10
  );

  const Whitelist = await ethers.getContractFactory("WhitelistManager");
  const InvUsdToken = await ethers.getContractFactory("InvUsdToken");
  const FundingMgr = await ethers.getContractFactory("FundingManagerContract");

  // Existing contracts named in the environment are all checked before anything is broadcast.
  async function attachExisting(envKey, factory, kind) {
    const address = process.env[envKey];
    if (!address) return null;
    validateAddress(envKey, address);
    const contract = factory.attach(address);
    await assertAttachable(kind, contract, deployer.address, fundingConfig);
    console.log(`\u2139\uFE0F Using existing ${kind} at:`, contract.address);
    return contract;
  }
  let whitelist = await attachExisting("WHITELIST_ADDRESS", Whitelist, "WhitelistManager");
  let invUsd = await attachExisting("INVUSD_ADDRESS", InvUsdToken, "InvUsdToken");
  let fundingMgr = await attachExisting("FUNDING_MANAGER_ADDRESS", FundingMgr, "FundingManagerContract");

  if (!whitelist) {
    console.log("\u23F3 Deploying WhitelistManager...");
    whitelist = await Whitelist.deploy();
    console.log("   tx:", whitelist.deployTransaction.hash);
    assertReceipt(await whitelist.deployTransaction.wait(CONFIRMATIONS), "WhitelistManager deploy");
    console.log("\u2705 WhitelistManager deployed at:", whitelist.address);
  }

  if (!invUsd) {
    console.log("\u23F3 Deploying InvUsdToken...");
    invUsd = await InvUsdToken.deploy();
    console.log("   tx:", invUsd.deployTransaction.hash);
    assertReceipt(await invUsd.deployTransaction.wait(CONFIRMATIONS), "InvUsdToken deploy");
    console.log("\u2705 INV-USD Token deployed at:", invUsd.address);
  }

  if (!fundingMgr) {
    console.log("\u23F3 Deploying FundingManagerContract...");
    fundingMgr = await FundingMgr.deploy(fundingConfig);
    console.log("   tx:", fundingMgr.deployTransaction.hash);
    assertReceipt(await fundingMgr.deployTransaction.wait(CONFIRMATIONS), "FundingManagerContract deploy");
    console.log("\u2705 FundingManagerContract deployed at:", fundingMgr.address);
  }

  // Mirror dv-test.js: Print constructor arguments for debugging
  console.log("Constructor Arguments:");
  console.log(`  _priceFeedAddress: ${priceFeedAddress}`);
  console.log(`  _initialCeo: ${initialCeo}`);
  console.log(`  _initialEndorsers: [${initialEndorsers.join(', ')}]`);
  console.log(`  _treasuryOwner: ${treasuryOwner}`);
  console.log(`  _invUsdToken: ${invUsd.address}`);
  console.log(`  _whitelistManager: ${whitelist.address}`);
  console.log(`  _fundingManager: ${fundingMgr.address}`);
  console.log(`  FundingManagerContract.minForVoters: ${await fundingMgr.minForVoters()}`);

  // GovernanceManager (initial E-CEO and Endorsers) comes before the DAO, which takes its address.
  const Governance = await ethers.getContractFactory("GovernanceManager");
  console.log("\u23F3 Deploying GovernanceManager...");
  const governance = await Governance.deploy(initialCeo, initialEndorsers, governanceConfig);
  console.log("   tx:", governance.deployTransaction.hash);
  assertReceipt(await governance.deployTransaction.wait(CONFIRMATIONS), "GovernanceManager deploy");
  console.log("\u2705 GovernanceManager deployed at:", governance.address);

  // BuybackManager comes before the DAO too, which takes its address for good.
  const Buyback = await ethers.getContractFactory("BuybackManager");
  console.log("\u23F3 Deploying BuybackManager...");
  const buyback = await Buyback.deploy(stablecoin, uniswapV2Factory);
  console.log("   tx:", buyback.deployTransaction.hash);
  assertReceipt(await buyback.deployTransaction.wait(CONFIRMATIONS), "BuybackManager deploy");
  console.log("\u2705 BuybackManager deployed at:", buyback.address);

  const DAO = await ethers.getContractFactory("INVTRON_DAO");
  console.log("\u23F3 Deploying INVTRON_DAO...");
  const daoTx = await DAO.getDeployTransaction(
    priceFeedAddress,
    treasuryOwner,
    invUsd.address,
    whitelist.address,
    fundingMgr.address,
    governance.address,
    buyback.address,
    daoConfig,
    nonVotingWallets
  );
  const daoSent = await deployer.sendTransaction(daoTx);
  console.log("   tx:", daoSent.hash);
  let daoReceipt;
  try {
    daoReceipt = await deployer.provider.waitForTransaction(
      daoSent.hash,
      CONFIRMATIONS,
      DEPLOY_TIMEOUT
    );
  } catch (err) {
    if (err && err.code === "TIMEOUT") {
      const explorer = `https://etherscan.io/tx/${daoSent.hash}`;
      console.warn(
        `\u26A0\uFE0F waitForTransaction timed out after ${DEPLOY_TIMEOUT}ms.\n   Check status: ${explorer}\n   Increase DEPLOY_TX_TIMEOUT_MS to wait longer.`
      );
      daoReceipt = await deployer.provider.getTransactionReceipt(daoSent.hash);
    } else {
      throw err;
    }
  }
  if (!daoReceipt || !daoReceipt.contractAddress) {
    throw new Error("INVTRON_DAO deployment failed or timed out");
  }
  assertReceipt(daoReceipt, "INVTRON_DAO deploy");
  const dao = DAO.attach(daoReceipt.contractAddress);
  // Wire the GovernanceManager first: it fixes the initial Endorsers' INV bars.
  assertReceipt(await (await governance.setDao(dao.address)).wait(CONFIRMATIONS), "GovernanceManager.setDao");
  assertReceipt(await (await buyback.setDao(dao.address)).wait(CONFIRMATIONS), "BuybackManager.setDao");
  assertReceipt(await (await whitelist.setDao(dao.address)).wait(CONFIRMATIONS), "WhitelistManager.setDao");
  assertReceipt(await (await fundingMgr.setDao(dao.address)).wait(CONFIRMATIONS), "FundingManagerContract.setDao");
  assertReceipt(await (await invUsd.transferOwnership(dao.address)).wait(CONFIRMATIONS), "InvUsdToken.transferOwnership");
  // Final wiring assertions: any mismatch aborts the deployment.
  assertSameAddress(await whitelist.dao(), dao.address, "WhitelistManager.dao");
  assertSameAddress(await fundingMgr.dao(), dao.address, "FundingManagerContract.dao");
  assertSameAddress(await invUsd.owner(), dao.address, "InvUsdToken.owner");
  assertSameAddress(await dao.invUsdToken(), invUsd.address, "DAO.invUsdToken");
  await assertGovernanceWiring(dao, governance);
  await assertBuybackWiring(dao, buyback, { stablecoin, factory: uniswapV2Factory, governance: governance.address, fundingMgr: fundingMgr.address });
  assertSameAddress(await whitelist.governance(), governance.address, "WhitelistManager.governance");
  assertSameAddress(await fundingMgr.governance(), governance.address, "FundingManagerContract.governance");
  // Appoint the platform's verifier and access-logger wallets (E-CEO only)
  if (deployer.address.toLowerCase() === initialCeo.toLowerCase()) {
    for (const v of verifiers) await assertReceipt(await (await whitelist.setVerifier(v, true)).wait(CONFIRMATIONS), `setVerifier(${v})`);
    for (const l of accessLoggers) await assertReceipt(await (await whitelist.setAccessLogger(l, true)).wait(CONFIRMATIONS), `setAccessLogger(${l})`);
    await assertVerifiersAppointed(whitelist, verifiers);
    console.log("\u2705 Verifiers:", verifiers.join(", "), "| Access loggers:", accessLoggers.join(", ") || "none");
  } else {
    // Only the E-CEO can appoint: the contracts are deployed, but the run ends with a failure status.
    process.exitCode = 1;
    console.warn(
      "\u26A0\uFE0F DEPLOYMENT INCOMPLETE: the deployer is not the initial E-CEO, so no verifier is appointed. " +
        `The E-CEO must call on WhitelistManager ${whitelist.address}: setVerifier(addr, true) for [${verifiers.join(", ")}] ` +
        `and setAccessLogger(addr, true) for [${accessLoggers.join(", ")}], then check isVerifier(addr).`
    );
  }

  // Initial Endorsers must be verified for the Endorser role and hold $10,000 of INV to vote (M-7).
  // Verification is the E-CEO's call; the INV must be sent by the holder of the initial supply.
  if (deployer.address.toLowerCase() === initialCeo.toLowerCase()) {
    const expiry = Math.floor(Date.now() / 1000) + 365 * 86400;
    for (const e of initialEndorsers) {
      const commitment = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(`initial-endorser:${e.toLowerCase()}`));
      assertReceipt(await (await whitelist.recordVerification(e, 2, expiry, commitment)).wait(CONFIRMATIONS), `recordVerification(${e})`);
    }
    console.log(`\u2705 Verified ${initialEndorsers.length} initial Endorsers for the Endorser role (1 year)`);
  } else {
    console.warn(
      "\u26A0\uFE0F The deployer is not the initial E-CEO. The E-CEO must call on WhitelistManager " +
        `${whitelist.address}: recordVerification(addr, 2, expiresAt, commitment) for each initial Endorser [${initialEndorsers.join(", ")}].`
    );
  }
  console.warn(
    "\u26A0\uFE0F Each initial Endorser also needs at least $10,000 of INV at the TWAP (ENDORSER_REQUIRED_BALANCE_USD) " +
      "to vote or to take a seat. Send it from the initial supply holder before the first election."
  );

  const infoPath = path.join(__dirname, "..", "info", "addressInfo.json");
  const info = addressInfo({ dao, invUsd, whitelist, fundingMgr, governance, buyback });
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2));
  console.log("\u2139\uFE0F Saved deployment info to", infoPath);
  console.log("\u2705 INVTRON DAO deployed at:", dao.address);
  console.log("\u2705 INV-USD Token at:", invUsd.address);
  console.log("\u2705 WhitelistManager at:", whitelist.address);
  console.log("\u2705 FundingManagerContract at:", fundingMgr.address);
  console.log("\u2705 GovernanceManager at:", governance.address);
  console.log("\u2705 BuybackManager at:", buyback.address);
  console.warn(
    "\u26A0\uFE0F Buy-back purchases wait until the Uniswap v2 pool of the stablecoin and INV " +
      `(${dao.address}) exists and holds at least $40,000 of the stablecoin.`
  );

  // Update project-details/ContractRef.txt for UI developers (include full code)
  try {
    const deployedMap = {
      INVTRON_DAO: dao.address,
      InvUsdToken: invUsd.address,
      WhitelistManager: whitelist.address,
      FundingManagerContract: fundingMgr.address,
      GovernanceManager: governance.address,
      BuybackManager: buyback.address,
    };
    const contractsDir = path.join(__dirname, "..", "contracts");
    const libsDir = path.join(contractsDir, "libraries");
    const items = [];
    // Top-level contracts (exclude interfaces and libraries subfolders)
    fs.readdirSync(contractsDir)
      .filter((f) => f.endsWith(".sol"))
      .sort()
      .forEach((file) => {
        const name = file.replace(/\.sol$/, "");
        const fullPath = path.join(contractsDir, file);
        const code = fs.readFileSync(fullPath, "utf8");
        items.push({
          kind: "Contract",
          name,
          source: path.posix.join("contracts", file),
          address: deployedMap[name] || "N/A",
          code,
        });
      });
    // Libraries
    if (fs.existsSync(libsDir)) {
      fs.readdirSync(libsDir)
        .filter((f) => f.endsWith(".sol"))
        .sort()
        .forEach((file) => {
          const name = file.replace(/\.sol$/, "");
          const fullPath = path.join(libsDir, file);
          const code = fs.readFileSync(fullPath, "utf8");
          items.push({
            kind: "Library",
            name,
            source: path.posix.join("contracts", "libraries", file),
            address: "N/A",
            code,
          });
        });
    }
    const headerLines = [
      "Generated Contract & Library Reference",
      `Generated by dv-main.js on ${new Date().toISOString()}`,
      `Network: ${network.name}`,
      `Deployer: ${deployer.address}`,
    ];
    const blocks = items.map((it) => [
      `${it.kind}: ${it.name}`,
      `Source: ${it.source}`,
      `Address: ${it.address}`,
      `Code:`,
      it.code.trimEnd(),
    ].join("\n"));
    const out = headerLines.join("\n") + "\n\n" + blocks.join("\n\n") + "\n";
    const refPath = path.join(__dirname, "..", "project-details", "ContractRef.txt");
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    fs.writeFileSync(refPath, out, "utf8");
    console.log("\u2705 Wrote contract reference to:", refPath);
  } catch (e) {
    console.warn("\u26A0\uFE0F Could not write project-details/ContractRef.txt:", e.message || e);
  }

  // Write ABI artifacts for the UI
  try {
    const artifactPath = path.join(
      __dirname,
      "..",
      "artifacts",
      "contracts",
      "INVTRON_DAO.sol",
      "INVTRON_DAO.json"
    );
    const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
    const infoDir = path.join(__dirname, "..", "info");
    const uiAbiJsonPath = path.join(infoDir, "ABI.json");
    // Keep the UI artifact light: ABI only
    fs.writeFileSync(uiAbiJsonPath, JSON.stringify({ abi: artifact.abi }, null, 2));
    console.log("\u2705 Updated UI ABI at:", uiAbiJsonPath);

    // WhitelistManager ABI
    const wlArtifactPath = path.join(
      __dirname,
      "..",
      "artifacts",
      "contracts",
      "WhitelistManager.sol",
      "WhitelistManager.json"
    );
    const wlArtifact = JSON.parse(fs.readFileSync(wlArtifactPath, "utf8"));
    const wlJsonPath = path.join(infoDir, "WL-ABI.json");
    fs.writeFileSync(wlJsonPath, JSON.stringify({ abi: wlArtifact.abi }, null, 2));
    console.log("\u2705 Updated UI WL ABI at:", wlJsonPath);

    // FundingManagerContract ABI
    const fmArtifactPath = path.join(
      __dirname,
      "..",
      "artifacts",
      "contracts",
      "FundingManagerContract.sol",
      "FundingManagerContract.json"
    );
    const fmArtifact = JSON.parse(fs.readFileSync(fmArtifactPath, "utf8"));
    const fmJsonPath = path.join(infoDir, "FM-ABI.json");
    fs.writeFileSync(fmJsonPath, JSON.stringify({ abi: fmArtifact.abi }, null, 2));
    console.log("\u2705 Updated UI FR ABI at:", fmJsonPath);

    const gmArtifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", "GovernanceManager.sol", "GovernanceManager.json"), "utf8"));
    const gmJsonPath = path.join(infoDir, "GM-ABI.json");
    fs.writeFileSync(gmJsonPath, JSON.stringify({ abi: gmArtifact.abi }, null, 2));
    console.log("\u2705 Updated UI GM ABI at:", gmJsonPath);

    const bmArtifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", "BuybackManager.sol", "BuybackManager.json"), "utf8"));
    const bmJsonPath = path.join(infoDir, "BM-ABI.json");
    fs.writeFileSync(bmJsonPath, JSON.stringify({ abi: bmArtifact.abi }, null, 2));
    console.log("\u2705 Updated UI BM ABI at:", bmJsonPath);

    // InvUsdToken ABI
    const invusdArtifactPath = path.join(
      __dirname,
      "..",
      "artifacts",
      "contracts",
      "InvUsdToken.sol",
      "InvUsdToken.json"
    );
    const invusdArtifact = JSON.parse(fs.readFileSync(invusdArtifactPath, "utf8"));
    const invusdJsonPath = path.join(infoDir, "INVUSD-ABI.json");
    fs.writeFileSync(invusdJsonPath, JSON.stringify({ abi: invusdArtifact.abi }, null, 2));
    console.log("\u2705 Updated UI INVUSD ABI at:", invusdJsonPath);
  } catch (e) {
    console.warn("\u26A0\uFE0F Could not write UI ABI:", e.message || e);
  }

  console.log("\u23F3 Waiting for Etherscan to index...");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(parseInt(process.env.VERIFY_INITIAL_WAIT_MS || "60000", 10));

  async function verifyWithRetry({ address, args = [], contract }) {
    const maxAttempts = parseInt(process.env.VERIFY_ATTEMPTS || "5", 10);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const opts = { address, constructorArguments: args };
        if (contract) opts.contract = contract;
        console.log(`\u23F3 Verifying ${contract || address} (attempt ${attempt}/${maxAttempts})...`);
        await run("verify:verify", opts);
        console.log("\u2705 Verified:", contract || address);
        return;
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        if (/already verified/i.test(msg)) {
          console.log("\u2705 Already verified:", contract || address);
          return;
        }
        if (/does not have bytecode|Unable to locate ContractCode/i.test(msg)) {
          const delay = Math.min(120000, 30000 * attempt);
          console.warn(`\u26A0\uFE0F Indexing lag for ${address}. Waiting ${Math.floor(delay/1000)}s...`);
          await sleep(delay);
          continue;
        }
        console.error("\u274C Verification error:", msg);
        console.warn(`   Skipping ${contract || address}: retry with npx hardhat verify; the deployment itself succeeded`);
        return;
      }
    }
  }

  await verifyWithRetry({ address: whitelist.address, args: [], contract: "contracts/WhitelistManager.sol:WhitelistManager" });
  await verifyWithRetry({ address: invUsd.address, args: [], contract: "contracts/InvUsdToken.sol:InvUsdToken" });
  await verifyWithRetry({ address: fundingMgr.address, args: [fundingConfig], contract: "contracts/FundingManagerContract.sol:FundingManagerContract" });
  await verifyWithRetry({ address: governance.address, args: [initialCeo, initialEndorsers, governanceConfig], contract: "contracts/GovernanceManager.sol:GovernanceManager" });
  await verifyWithRetry({ address: buyback.address, args: [stablecoin, uniswapV2Factory], contract: "contracts/BuybackManager.sol:BuybackManager" });
  await verifyWithRetry({
    address: dao.address,
    args: [
      priceFeedAddress,
      treasuryOwner,
      invUsd.address,
      whitelist.address,
      fundingMgr.address,
      governance.address,
      buyback.address,
      daoConfig,
      nonVotingWallets,
    ],
    contract: "contracts/INVTRON_DAO.sol:INVTRON_DAO",
  });
}

main().catch((err) => {
  console.error("\u274C Deployment script failed:", err);
  process.exit(1);
});
