// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IInvtronDao {
    // External dependencies
    function whitelistManager() external view returns (address);
    function fundingManager() external view returns (address);
    function governance() external view returns (address);
    function buybackWallet() external view returns (address);

    // GovernanceManager reads and hooks
    function balanceOf(address account) external view returns (uint256);
    function balancesOf(address[] calldata accounts) external view returns (uint256[] memory);
    function endorserSupport(address candidate) external view returns (uint256);
    function supportsOf(address[] calldata candidates) external view returns (uint256[] memory);
    function lastPrice() external view returns (int);
    function lastPriceAt() external view returns (uint256);
    function pendingFeed() external view returns (address);
    function feedProposalNonce() external view returns (uint256);
    function prepareCeoBallot(address caller, address tokenHolder, uint256 minUnlock)
        external
        returns (address voter, uint256 power);
    function cancelPendingFeed(uint256 cancelVotes) external;
    function proposeFeedByEndorsers(address newFeed) external;
    function endFeedTerm(uint256 cancelVotes, bool newTerm) external;
    function getExchangeState(uint256 requestId)
        external
        view
        returns (uint256 limit, uint256 exchanged, uint256 lastDay, uint256 remaining);
    function exchangeBraked(uint256 requestId) external view returns (bool);
    function setExchangeBrake(uint256 requestId, bool braked) external;
    function setGovernanceLock(address account, uint256 amount) external;
    function lockSupport(address candidate) external;
    function clearVotingDelegate(address holder) external;

    // Manager hooks
    function prepareFundingVote(address caller, address tokenHolder) external returns (address voter);
    function lockTokensForFunding(address voter, uint256 minUnlock) external;
    function getDelegate(address voter) external view returns (address);

    // Price feed helper
    function getLatestUsdPrice() external view returns (int);
    function MIN_VALID_PRICE() external view returns (uint256);

    // BuybackManager
    function buybackReferencePrice() external view returns (uint256);
    function burnForBuyback(uint256 requestId, uint256 amount) external;

    // Weighted-average balance age helper
    function balanceAge(address user) external view returns (uint256);

    // Minting hooks
    function mintGovByManager(address to, uint256 amount) external;
    function mintInvUsdByManager(address to, uint256 amount) external;

    // Exchange seeding
    function dailyLimitPercent() external view returns (uint256);
    function seedExchangeRemaining(uint256 id, uint256 amount, uint256 dailyPercent) external;
    function freeHeadroomTokens(address user) external view returns (uint256);

    // Fee collection (funding requests and applications)
    function FUNDING_REQUEST_FEE() external view returns (uint256);
    function collectInvFee(address from, uint256 amount) external;
    // already public in DAO via public mappings; surface here for Funding manager
    function tokenUnlockTimeForFundingVote(address user) external view returns (uint256);

    // New helpers for amount-aware clamping by vote type
    function freeTokensForCeo(address user) external view returns (uint256);
    function freeTokensForFunding(address user) external view returns (uint256);
    // Optional: expose raw getPastVotes shim if needed elsewhere
    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256);
 }