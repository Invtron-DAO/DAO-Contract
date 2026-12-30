/* dv-test.js — resilient Sepolia deploy with fee bumps + pending nonce safety */

const { ethers, run, network } = require("hardhat");
const dotenv = require("dotenv");
const { addressInfo, assertBuybackPool, assertBuybackWiring, assertGovernanceWiring, assertReceipt, assertSameAddress, validateAddress, assertNoDuplicates, nonVotingList } = require("./lib/deploy-checks");
const fs = require("fs");
const path = require("path");

// Testnet deployment: WhitelistManager, InvUsdToken, FundingManagerContract, GovernanceManager, BuybackManager and
// INVTRON_DAO, their wiring, the verifiers and the initial Endorsers' verification. Settings come from constructor.env; their meaning is in
// README.md.
// Load .env first, then constructor.env (overrides for constructor args)

dotenv.config({ path: ".env" });
dotenv.config({ path: "constructor.env", override: true });

async function main() {
  // ---------- Network guard ----------
  if (network.name !== "sepolia") {
    throw new Error("dv-test.js deploys only to sepolia");
  }

  // ---------- Env (injected by your CI/local .env) ----------
  // RPC / keys (Hardhat uses these via config; referenced here for clarity)
  const INFURA_PROJECT_ID = process.env.INFURA_PROJECT_ID || "";
  const INFURA_PROJECT_SECRET = process.env.INFURA_PROJECT_SECRET || "";
  const PRIVATE_KEY = process.env.PRIVATE_KEY || "";
  const Etherscan_API_Key = process.env.Etherscan_API_Key || "";

  // Deployment tuning
  const DEPLOY_CONFIRMATIONS = Math.max(
    1,
    parseInt(process.env.DEPLOY_CONFIRMATIONS || "1", 10)
  );
  const VERIFY_ATTEMPTS = parseInt(process.env.VERIFY_ATTEMPTS || "5", 10);
  const INITIAL_WAIT_MS = parseInt(process.env.INITIAL_WAIT_MS || "20000", 10);
  const BUMP_INTERVAL_MS = parseInt(process.env.BUMP_INTERVAL_MS || "45000", 10);
  const MAX_BUMPS = parseInt(process.env.MAX_BUMPS || "6", 10);
  const DEPLOY_TX_TIMEOUT_MS = parseInt(
    process.env.DEPLOY_TX_TIMEOUT_MS || "600000",
    10
  );

  // Optional pre-deployed addresses
  const WHITELIST_ADDRESS = process.env.WHITELIST_ADDRESS;
  const INVUSD_ADDRESS = process.env.INVUSD_ADDRESS;
  const FUNDING_MANAGER_ADDRESS = process.env.FUNDING_MANAGER_ADDRESS;

  // Constructor args (from constructor.env; can be in .env as fallback)
  const priceFeedAddress = process.env._priceFeedAddress;
  const initialCeo = process.env._initialCeo;
  const initialEndorsers = process.env._initialEndorsers
    ? process.env._initialEndorsers.split(/\s*,\s*/)
    : [];
  const treasuryOwner = process.env._treasuryOwner;
  // The buy-back pool: stablecoin and Uniswap v2 factory. Fixed for good once deployed.
  const stablecoin = process.env._stablecoin;
  const uniswapV2Factory = process.env._uniswapV2Factory;
  // Minimum distinct in-favour voters for a funding request to pass. Immutable once deployed.
  const minForVoters = Number(process.env._minForVoters);
  const endorserVotesForCeoPass = Number(process.env._endorserVotesForCeoPass);
  const endorserVotesForFundingPass = Number(process.env._endorserVotesForFundingPass);
  const baseRateBps = Number(process.env._baseRateBps);
  const maxRateBps = Number(process.env._maxRateBps);
  const maturationDays = Number(process.env._maturationDays);
  const poddSharePct = Number(process.env._poddSharePct);
  const minCountedHoldingUsd = BigInt(process.env._minCountedHoldingUsd || "1");
  const maturationPeriod = maturationDays * 86400;
  const minSoftCap = BigInt(process.env._minSoftCap || "0");
  // Range of the DAO's share of a startup, in basis points
  const minDaoShareBps = Number(process.env._minDaoShareBps);
  const maxDaoShareBps = Number(process.env._maxDaoShareBps);
  const fundingConfig = [minForVoters, endorserVotesForFundingPass, baseRateBps, maxRateBps, maturationPeriod, poddSharePct, minCountedHoldingUsd, minSoftCap, minDaoShareBps, maxDaoShareBps];
  const minValidPrice = BigInt(process.env._minValidPrice || "0");
  const maxPriceAge = Number(process.env._maxPriceAge || "86400");
  const yearlyMintCapBps = Number(process.env._yearlyMintCapBps || "500");
  const conversionFeeBps = Number(process.env._conversionFeeBps || "100");
  const minSeatSupportUsd = BigInt(process.env._minSeatSupportUsd || "1");
  const minCeoVoters = BigInt(process.env._minCeoVoters || "1");
  const ceoRemovalVotes = BigInt(process.env._ceoRemovalVotes || "3");
  const minCeoVoteValueUsd = BigInt(process.env._minCeoVoteValueUsd || "1");
  const daoConfig = [minValidPrice, maxPriceAge, yearlyMintCapBps, conversionFeeBps];
  const governanceConfig = [endorserVotesForCeoPass, minSeatSupportUsd, minCeoVoters, ceoRemovalVotes, minCeoVoteValueUsd];
  // Wallets that may not vote, fixed at deployment (comma-separated; may be empty on testnet)
  const nonVotingWallets = nonVotingList(process.env._nonVotingWallets);
  // Optional platform wallets the E-CEO appoints after deployment (comma-separated)
  const verifiers = process.env._verifiers ? process.env._verifiers.split(/\s*,\s*/) : [];
  const accessLoggers = process.env._accessLoggers ? process.env._accessLoggers.split(/\s*,\s*/) : [];

  // ---------- Signer / Provider ----------
  const [deployer] = await ethers.getSigners();
  const provider = deployer.provider;

  console.log("Network:", network.name);
  console.log("Deploying with address:", deployer.address);

  // ---------- Validation ----------
  function isAddr(v) {
    try {
      return !!v && ethers.utils.isAddress(v);
    } catch {
      return false;
    }
  }
  function requireAddr(name, v) {
    if (!isAddr(v)) throw new Error(`Invalid address for ${name}: ${v}`);
  }

  requireAddr("_priceFeedAddress", priceFeedAddress);
  requireAddr("_initialCeo", initialCeo);
  initialEndorsers.forEach((a, i) => requireAddr(`_initialEndorsers[${i}]`, a));
  requireAddr("_treasuryOwner", treasuryOwner);
  requireAddr("_stablecoin", stablecoin);
  requireAddr("_uniswapV2Factory", uniswapV2Factory);
  verifiers.forEach((a, i) => requireAddr(`_verifiers[${i}]`, a));
  accessLoggers.forEach((a, i) => requireAddr(`_accessLoggers[${i}]`, a));
  if (!Number.isInteger(minForVoters) || minForVoters < 1) {
    throw new Error(`_minForVoters must be a positive integer (got ${process.env._minForVoters})`);
  }

  for (const [k, v] of Object.entries({ _endorserVotesForCeoPass: endorserVotesForCeoPass, _endorserVotesForFundingPass: endorserVotesForFundingPass, _baseRateBps: baseRateBps, _maxRateBps: maxRateBps, _maturationDays: maturationDays, _poddSharePct: poddSharePct, _minDaoShareBps: minDaoShareBps, _maxDaoShareBps: maxDaoShareBps })) {
    if (!Number.isInteger(v) || v < 0) throw new Error(`${k} must be set in constructor.env as a non-negative integer`);
  }
  if (endorserVotesForCeoPass < 1 || endorserVotesForFundingPass < 1 || maturationDays < 1 || maxRateBps < 1 || maxRateBps > 10000 || baseRateBps > maxRateBps || poddSharePct > 100) {
    throw new Error("Invalid settings: thresholds >= 1, base <= max <= 10000 bps, maturation >= 1 day, PoDD share <= 100");
  }
  if (minDaoShareBps < 1 || minDaoShareBps > maxDaoShareBps || maxDaoShareBps > 10000) {
    throw new Error("Invalid settings: 1 <= _minDaoShareBps <= _maxDaoShareBps <= 10000 bps");
  }

  const bal = await provider.getBalance(deployer.address);
  if (bal.lt(ethers.utils.parseEther("0.02"))) {
    console.warn(
      "⚠️  Low balance on Sepolia. Consider funding ~0.05 ETH to cover deploy + bumps."
    );
  }

  // ---------- Fee & send helpers (resilient pending handling) ----------
  // Multiplier as (x100 integer) to avoid float math
  function mulBN(bn, times100) {
    return bn.mul(ethers.BigNumber.from(times100)).div(100);
  }

  async function suggestFees(times100 = 200 /* default 2.00x */) {
    const fd = await provider.getFeeData();
    const base = fd.maxFeePerGas || ethers.utils.parseUnits("30", "gwei");
    const tip = fd.maxPriorityFeePerGas || ethers.utils.parseUnits("2", "gwei");
    // On testnets, be generous (miners often ignore tiny tips)
    const maxPriorityFeePerGas = mulBN(tip, Math.max(200, times100)); // ≥2x tip
    // Ensure maxFee >> base to withstand spikes
    const maxFeePerGas = mulBN(base, Math.max(200, times100)).add(
      maxPriorityFeePerGas
    );
    return { maxFeePerGas, maxPriorityFeePerGas };
  }

  // Send a tx and if it lingers, replace with higher-fee tx using SAME nonce
  async function sendAndWait(txRequest, label = "tx") {
    const nonce = await provider.getTransactionCount(
      deployer.address,
      "pending"
    );

    let attempt = 0;
    let lastHash;
    let times100 = 200; // start at 2.00x suggested baseline

    // Ensure EIP-1559 type:2 and attach fees if absent
    let fees = await suggestFees(times100);
    txRequest = {
      type: 2,
      ...txRequest,
      nonce,
      maxFeePerGas: txRequest.maxFeePerGas || fees.maxFeePerGas,
      maxPriorityFeePerGas:
        txRequest.maxPriorityFeePerGas || fees.maxPriorityFeePerGas,
    };

    while (attempt <= MAX_BUMPS) {
      attempt++;
      const txResp = await deployer.sendTransaction(txRequest);
      lastHash = txResp.hash;
      console.log(
        `📤 Sent ${label} (attempt ${attempt}/${MAX_BUMPS + 1}) nonce=${nonce} hash=${lastHash}`
      );

      // First try the normal wait (fast path)
      try {
        const rec = await txResp.wait(DEPLOY_CONFIRMATIONS);
        assertReceipt(rec, label);
        console.log(
          `✅ Mined ${label} at block ${rec.blockNumber} (nonce=${nonce})`
        );
        return rec;
      } catch (err) {
        // A mined-but-reverted transaction is a hard failure, never retried or treated as success.
        if (err && (err.receipt || /failed/.test(String(err.message)) && /status/.test(String(err.message)))) throw err;
        // otherwise fall through to the explicit wait with timeout
      }

      // Explicit wait with timeout (covers replacement/edge cases)
      const timeoutMs = INITIAL_WAIT_MS + (attempt - 1) * BUMP_INTERVAL_MS;
      try {
        const mined = await provider.waitForTransaction(
          lastHash,
          DEPLOY_CONFIRMATIONS,
          timeoutMs
        );
        if (mined && mined.blockNumber) {
          assertReceipt(mined, label);
          console.log(
            `✅ Mined ${label} (post-wait) at block ${mined.blockNumber}`
          );
          return mined;
        }
      } catch {
        // timed out
      }

      if (attempt > MAX_BUMPS) break;

      // Bump ~20–30% each round
      times100 = Math.floor(times100 * 1.25);
      fees = await suggestFees(times100);
      txRequest.maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
      txRequest.maxFeePerGas = fees.maxFeePerGas;
      console.warn(
        `⚠️  ${label} still pending. Replacing with higher fees: tip=${ethers.utils.formatUnits(
          fees.maxPriorityFeePerGas,
          "gwei"
        )} gwei, maxFee=${ethers.utils.formatUnits(fees.maxFeePerGas, "gwei")} gwei`
      );
    }

    const explorer = `https://sepolia.etherscan.io/tx/${lastHash}`;
    throw new Error(
      `Gave up on ${label} after ${MAX_BUMPS + 1} attempts. Check ${explorer}`
    );
  }

  async function robustDeploy(factory, args = [], label = "contract") {
    const deployTx = factory.getDeployTransaction(...args);
    // Estimate gas with cushion
    const estimated = await provider.estimateGas({
      ...deployTx,
      from: deployer.address,
    });
    const gasLimit = estimated.mul(120).div(100); // +20%
    const rec = await sendAndWait({ ...deployTx, gasLimit }, `deploy ${label}`);
    const address = rec.contractAddress;
    if (!address) throw new Error(`No contractAddress in receipt for ${label}`);
    console.log(`🏁 ${label} deployed at ${address}`);
    return { address, receipt: rec };
  }

  // ---------- Address checks before anything is broadcast ----------
  validateAddress("_priceFeedAddress", priceFeedAddress);
  validateAddress("_initialCeo", initialCeo);
  validateAddress("_treasuryOwner", treasuryOwner);
  initialEndorsers.forEach((a, i) => validateAddress(`_initialEndorsers[${i}]`, a));
  assertNoDuplicates("_initialEndorsers", initialEndorsers);
  await assertBuybackPool(provider, stablecoin, uniswapV2Factory);

  // ---------- Show constructor arguments ----------
  console.log("Constructor Arguments:");
  console.log(`  _priceFeedAddress: ${priceFeedAddress}`);
  console.log(`  _initialCeo: ${initialCeo}`);
  console.log(`  _initialEndorsers: [${initialEndorsers.join(", ")}]`);
  console.log(`  _treasuryOwner: ${treasuryOwner}`);
  console.log(`  _stablecoin: ${stablecoin}`);
  console.log(`  _uniswapV2Factory: ${uniswapV2Factory}`);
  console.log(`  _nonVotingWallets: [${nonVotingWallets.join(", ")}]`);

  // ---------- Deploy / attach contracts ----------
  // WhitelistManager
  const Whitelist = await ethers.getContractFactory("WhitelistManager");
  let whitelist;
  if (isAddr(WHITELIST_ADDRESS)) {
    whitelist = Whitelist.attach(WHITELIST_ADDRESS);
    console.log("ℹ️ Using existing WhitelistManager at:", whitelist.address);
  } else {
    console.log("⏳ Deploying WhitelistManager...");
    const { address } = await robustDeploy(Whitelist, [], "WhitelistManager");
    whitelist = Whitelist.attach(address);
  }

  // InvUsdToken
  const InvUsdToken = await ethers.getContractFactory("InvUsdToken");
  let invUsd;
  if (isAddr(INVUSD_ADDRESS)) {
    invUsd = InvUsdToken.attach(INVUSD_ADDRESS);
    console.log("ℹ️ Using existing InvUsdToken at:", invUsd.address);
  } else {
    console.log("⏳ Deploying InvUsdToken...");
    const { address } = await robustDeploy(InvUsdToken, [], "InvUsdToken");
    invUsd = InvUsdToken.attach(address);
  }

  // FundingManagerContract
  const FundingMgr = await ethers.getContractFactory("FundingManagerContract");
  let fundingMgr;
  if (isAddr(FUNDING_MANAGER_ADDRESS)) {
    fundingMgr = FundingMgr.attach(FUNDING_MANAGER_ADDRESS);
    console.log(
      "ℹ️ Using existing FundingManagerContract at:",
      fundingMgr.address
    );
  } else {
    console.log("⏳ Deploying FundingManagerContract...");
    const { address } = await robustDeploy(
      FundingMgr,
      [fundingConfig],
      "FundingManagerContract"
    );
    fundingMgr = FundingMgr.attach(address);
  }

  // GovernanceManager (initial E-CEO and Endorsers) comes before the DAO, which takes its address.
  const Governance = await ethers.getContractFactory("GovernanceManager");
  const governanceArgs = [initialCeo, initialEndorsers, governanceConfig];
  console.log("⏳ Deploying GovernanceManager...");
  const { address: governanceAddress } = await robustDeploy(Governance, governanceArgs, "GovernanceManager");
  const governance = Governance.attach(governanceAddress);

  // BuybackManager comes before the DAO too, which takes its address for good.
  const Buyback = await ethers.getContractFactory("BuybackManager");
  const buybackArgs = [stablecoin, uniswapV2Factory];
  console.log("⏳ Deploying BuybackManager...");
  const { address: buybackAddress } = await robustDeploy(Buyback, buybackArgs, "BuybackManager");
  const buyback = Buyback.attach(buybackAddress);

  // INVTRON_DAO
  const DAO = await ethers.getContractFactory("INVTRON_DAO");
  const daoArgs = [
    priceFeedAddress,
    treasuryOwner,
    invUsd.address,
    whitelist.address,
    fundingMgr.address,
    governance.address,
    buyback.address,
    daoConfig,
    nonVotingWallets,
  ];
  console.log("⏳ Deploying INVTRON_DAO...");
  const { address: daoAddress } = await robustDeploy(
    DAO,
    daoArgs,
    "INVTRON_DAO"
  );
  const dao = DAO.attach(daoAddress);

  // Wire up DAO relationships (use resilient sender)
  // The GovernanceManager first: it fixes the initial Endorsers' INV bars.
  await sendAndWait(
    await governance.populateTransaction.setDao(dao.address),
    "GovernanceManager.setDao"
  );
  await sendAndWait(
    await buyback.populateTransaction.setDao(dao.address),
    "BuybackManager.setDao"
  );
  await sendAndWait(
    await whitelist.populateTransaction.setDao(dao.address),
    "WhitelistManager.setDao"
  );
  await sendAndWait(
    await fundingMgr.populateTransaction.setDao(dao.address),
    "FundingManagerContract.setDao"
  );
  if ((await whitelist.dao()).toLowerCase() !== dao.address.toLowerCase())
    throw new Error("WhitelistManager.dao mismatch; aborting");
  if ((await fundingMgr.dao()).toLowerCase() !== dao.address.toLowerCase())
    throw new Error("FundingManagerContract.dao mismatch; aborting");
  await sendAndWait(
    await invUsd.populateTransaction.transferOwnership(dao.address),
    "InvUsdToken.transferOwnership"
  );
  assertSameAddress(await invUsd.owner(), dao.address, "InvUsdToken.owner");
  assertSameAddress(await dao.invUsdToken(), invUsd.address, "DAO.invUsdToken");
  await assertGovernanceWiring(dao, governance);
  await assertBuybackWiring(dao, buyback, { stablecoin, factory: uniswapV2Factory, governance: governance.address, fundingMgr: fundingMgr.address });
  assertSameAddress(await whitelist.governance(), governance.address, "WhitelistManager.governance");
  assertSameAddress(await fundingMgr.governance(), governance.address, "FundingManagerContract.governance");

  // Appoint the platform's verifier and access-logger wallets (E-CEO only)
  if (verifiers.length || accessLoggers.length) {
    if (deployer.address.toLowerCase() === initialCeo.toLowerCase()) {
      for (const v of verifiers) {
        await sendAndWait(await whitelist.populateTransaction.setVerifier(v, true), `setVerifier(${v})`);
      }
      for (const l of accessLoggers) {
        await sendAndWait(await whitelist.populateTransaction.setAccessLogger(l, true), `setAccessLogger(${l})`);
      }
    } else {
      console.warn(
        "⚠️ The deployer is not the initial E-CEO. The E-CEO must call on WhitelistManager " +
          `${whitelist.address}: setVerifier(addr, true) for [${verifiers.join(", ")}] and ` +
          `setAccessLogger(addr, true) for [${accessLoggers.join(", ")}].`
      );
    }
  }
  // Initial Endorsers must be verified for the Endorser role and hold $10,000 of INV to vote (M-7).
  if (deployer.address.toLowerCase() === initialCeo.toLowerCase()) {
    const expiry = Math.floor(Date.now() / 1000) + 365 * 86400;
    for (const e of initialEndorsers) {
      const commitment = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(`initial-endorser:${e.toLowerCase()}`));
      await sendAndWait(await whitelist.populateTransaction.recordVerification(e, 2, expiry, commitment), `recordVerification(${e})`);
    }
  } else {
    console.warn(
      "⚠️ The deployer is not the initial E-CEO. The E-CEO must call on WhitelistManager " +
        `${whitelist.address}: recordVerification(addr, 2, expiresAt, commitment) for each initial Endorser [${initialEndorsers.join(", ")}].`
    );
  }
  console.warn(
    "⚠️ Each initial Endorser also needs at least $10,000 of INV at the TWAP to vote or take a seat. " +
      "Send it from the initial supply holder before the first election."
  );
  console.log("FundingManagerContract.minForVoters:", (await fundingMgr.minForVoters()).toString());

  // ---------- Save deployment info ----------
  const infoDir = path.join(__dirname, "..", "info");
  fs.mkdirSync(infoDir, { recursive: true });
  const infoPath = path.join(infoDir, "addressInfo.json");
  const info = addressInfo({ dao, invUsd, whitelist, fundingMgr, governance, buyback });
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2));
  console.log("ℹ️  Saved deployment info to", infoPath);

  // ---------- Write ContractRef.txt (full code for UI devs) ----------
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

    // Top-level contracts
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
      `Generated by dv-test.js on ${new Date().toISOString()}`,
      `Network: ${network.name}`,
      `Deployer: ${deployer.address}`,
    ];
    const blocks = items
      .map((it) =>
        [
          `${it.kind}: ${it.name}`,
          `Source: ${it.source}`,
          `Address: ${it.address}`,
          `Code:`,
          it.code.trimEnd(),
        ].join("\n")
      )
      .join("\n\n");
    const out = headerLines.join("\n") + "\n\n" + blocks + "\n";
    const refPath = path.join(
      __dirname,
      "..",
      "project-details",
      "ContractRef.txt"
    );
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    fs.writeFileSync(refPath, out, "utf8");
    console.log("✅ Wrote contract reference to:", refPath);
  } catch (e) {
    console.warn(
      "⚠️  Could not write project-details/ContractRef.txt:",
      e.message || e
    );
  }

  // ---------- Write minimal UI ABIs ----------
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
    const uiAbiJsonPath = path.join(infoDir, "ABI.json");
    fs.writeFileSync(
      uiAbiJsonPath,
      JSON.stringify({ abi: artifact.abi }, null, 2)
    );
    console.log("✅ Updated UI ABI at:", uiAbiJsonPath);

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
    fs.writeFileSync(
      wlJsonPath,
      JSON.stringify({ abi: wlArtifact.abi }, null, 2)
    );
    console.log("✅ Updated UI WL ABI at:", wlJsonPath);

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
    fs.writeFileSync(
      fmJsonPath,
      JSON.stringify({ abi: fmArtifact.abi }, null, 2)
    );
    console.log("✅ Updated UI FR ABI at:", fmJsonPath);

    const gmArtifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", "GovernanceManager.sol", "GovernanceManager.json"), "utf8"));
    const gmJsonPath = path.join(infoDir, "GM-ABI.json");
    fs.writeFileSync(gmJsonPath, JSON.stringify({ abi: gmArtifact.abi }, null, 2));
    console.log("✅ Updated UI GM ABI at:", gmJsonPath);

    const bmArtifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", "BuybackManager.sol", "BuybackManager.json"), "utf8"));
    const bmJsonPath = path.join(infoDir, "BM-ABI.json");
    fs.writeFileSync(bmJsonPath, JSON.stringify({ abi: bmArtifact.abi }, null, 2));
    console.log("✅ Updated UI BM ABI at:", bmJsonPath);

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
    fs.writeFileSync(
      invusdJsonPath,
      JSON.stringify({ abi: invusdArtifact.abi }, null, 2)
    );
    console.log("✅ Updated UI INVUSD ABI at:", invusdJsonPath);
  } catch (e) {
    console.warn("⚠️  Could not write UI ABI:", e.message || e);
  }

  // ---------- Copy generated files into the dashboard ----------
  // Override the dashboard location with DASHBOARD_DIR; set SKIP_DASHBOARD_COPY=true to skip.
  if (process.env.SKIP_DASHBOARD_COPY !== "true") {
    const dashboardDir =
      process.env.DASHBOARD_DIR ||
      "/Users/user/Downloads/Personal_Files/Codes/Invtron-DAO-Dashboard";
    const dashContractsDir = path.join(dashboardDir, "src", "contracts");
    const repoRoot = path.join(__dirname, "..");
    const copies = [
      ["info/addressInfo.json", "address.json"],
      ["info/ABI.json", "ABI.json"],
      ["info/FM-ABI.json", "FM-ABI.json"],
      ["info/WL-ABI.json", "WL-ABI.json"],
      ["info/GM-ABI.json", "GM-ABI.json"],
      ["info/BM-ABI.json", "BM-ABI.json"],
      ["info/INVUSD-ABI.json", "INVUSD-ABI.json"],
      ["project-details/ContractRef.txt", "ContractRef.txt"],
    ];

    if (!fs.existsSync(dashContractsDir)) {
      console.warn(`⚠️  Dashboard folder not found, skipping copy: ${dashContractsDir}`);
    } else {
      for (const [src, dest] of copies) {
        const srcPath = path.join(repoRoot, src);
        const destPath = path.join(dashContractsDir, dest);
        try {
          fs.copyFileSync(srcPath, destPath);
          console.log(`📋 Copied ${src} → src/contracts/${dest}`);
        } catch (e) {
          console.warn(`⚠️  Could not copy ${src}:`, e.message || e);
        }
      }

      // Check address.json kept its six keys and matches this deployment
      try {
        const copied = JSON.parse(
          fs.readFileSync(path.join(dashContractsDir, "address.json"), "utf8")
        );
        const bad = Object.entries(info).filter(
          ([k, v]) => copied[k] !== v
        );
        if (bad.length) {
          console.warn(
            "⚠️  Dashboard address.json is missing or has wrong keys:",
            bad.map(([k]) => k).join(", ")
          );
        } else {
          console.log("✅ Dashboard address.json has all six contract addresses");
        }
      } catch (e) {
        console.warn("⚠️  Could not check dashboard address.json:", e.message || e);
      }
    }
  }

  // ---------- Etherscan verify with retries ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  console.log("⏳ Waiting briefly for Etherscan indexing…");
  await sleep(INITIAL_WAIT_MS); // short initial wait; backoff will handle the rest

  async function verifyWithRetry({ address, args = [], contract }) {
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
      try {
        const opts = { address, constructorArguments: args };
        if (contract) opts.contract = contract;
        console.log(
          `⏳ Verifying ${contract || address} (attempt ${attempt}/${VERIFY_ATTEMPTS})…`
        );
        await run("verify:verify", opts);
        console.log("✅ Verified:", contract || address);
        return;
      } catch (err) {
        const msg = (err && err.message) ? err.message : String(err);
        if (/already verified/i.test(msg)) {
          console.log("✅ Already verified:", contract || address);
          return;
        }
        if (/does not have bytecode|Unable to locate ContractCode/i.test(msg)) {
          const delay = Math.min(120000, 30000 * attempt);
          console.warn(
            `⚠️  Indexing lag for ${address}. Waiting ${Math.floor(delay / 1000)}s…`
          );
          await sleep(delay);
          continue;
        }
        console.error("❌ Verification error:", msg);
        console.warn(`   Skipping ${contract || address}: run scripts/verify-sepolia.js to retry; the deployment itself succeeded`);
        return;
      }
    }
    console.warn(`⚠️  Verification attempts exhausted for ${address}`);
  }

  await verifyWithRetry({
    address: whitelist.address,
    args: [],
    contract: "contracts/WhitelistManager.sol:WhitelistManager",
  });

  await verifyWithRetry({
    address: invUsd.address,
    args: [],
    contract: "contracts/InvUsdToken.sol:InvUsdToken",
  });

  await verifyWithRetry({
    address: fundingMgr.address,
    args: [fundingConfig],
    contract: "contracts/FundingManagerContract.sol:FundingManagerContract",
  });

  await verifyWithRetry({
    address: governance.address,
    args: governanceArgs,
    contract: "contracts/GovernanceManager.sol:GovernanceManager",
  });

  await verifyWithRetry({
    address: buyback.address,
    args: buybackArgs,
    contract: "contracts/BuybackManager.sol:BuybackManager",
  });

  await verifyWithRetry({
    address: dao.address,
    args: daoArgs,
    contract: "contracts/INVTRON_DAO.sol:INVTRON_DAO",
  });

  // ---------- Summary ----------
  console.log("✅ INVTRON_DAO deployed at:", dao.address);
  console.log("✅ InvUsdToken at:", invUsd.address);
  console.log("✅ WhitelistManager at:", whitelist.address);
  console.log("✅ FundingManagerContract at:", fundingMgr.address);
  console.log("✅ GovernanceManager at:", governance.address);
  console.log("✅ BuybackManager at:", buyback.address);
}

// Entrypoint
main().catch((err) => {
  console.error("❌ Deployment script failed:", err);
  process.exit(1);
});
