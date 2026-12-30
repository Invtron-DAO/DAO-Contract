//Main Contract: INVTRON_DAO.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "./interfaces/AggregatorV3Interface.sol";
import "./libraries/VotingLib.sol";
import "./libraries/Errors.sol";
import "./libraries/PriceLib.sol";
import "./libraries/EndorserLib.sol";
import "./libraries/DelegateLib.sol";
import "./libraries/EventLib.sol";
import "./interfaces/IFundingManager.sol";
import "./InvUsdToken.sol";
import "./interfaces/IWhitelistManager.sol";
import "./interfaces/IGovernanceManager.sol";
import "./ExchangeManager.sol";

/**
 * @title INVTRON_DAO
 * @notice Core governance contract powering the Invtron ecosystem.
 * @dev Manages tokenized voting, funding requests and role based permissions.
 * The DAO issues INV governance tokens and an internal INV-USD voucher used
 * during funding rounds. Most state changing actions are gated by either the
 * CEO or a vote of the community. E-CEO elections and the Endorser board live in
 * GovernanceManager (`governance`); the token side of them (vote locks, proxy
 * mapping, Endorser support) stays here.
 */
contract INVTRON_DAO is ERC20, EIP712, ExchangeManager {

    // -------- Amount-aware helpers (independent CEO and funding locks) --------
    /// @notice Balance above the active CEO lock. A lock does not stop the holder from voting in a later election,
    ///         where its whole balance counts again.
    function freeTokensForCeo(address user) public view returns (uint256) {
        uint256 bal = balanceOf(user);
        uint256 req = (block.timestamp < tokenUnlockTimeForCeoVote[user])
            ? lockedBalanceForCeoVote[user]
            : 0;
        return bal > req ? bal - req : 0;
    }

    /// @notice Tokens that can be transferred, burned or paid as a fee now: balance minus the largest active lock.
    /// @dev The CEO vote, funding vote, governance and support locks overlap, so the same tokens may serve all of them.
    function freeHeadroomTokens(address user) public view returns (uint256) {
        uint256 bal = balanceOf(user);
        uint256 used = _transferLock(user);
        return bal > used ? bal - used : 0;
    }

    /// @dev The balance `user` must keep: the largest of its active locks.
    function _transferLock(address user) private view returns (uint256 req) {
        req = governanceLock[user];
        if (block.timestamp < tokenUnlockTimeForCeoVote[user] && lockedBalanceForCeoVote[user] > req) {
            req = lockedBalanceForCeoVote[user];
        }
        if (block.timestamp < tokenUnlockTimeForFundingVote[user] && lockedBalanceForFundingVote[user] > req) {
            req = lockedBalanceForFundingVote[user];
        }
        if (endorserVoterWeight[user] > req && _supportLocked(user)) {
            req = endorserVoterWeight[user];
        }
    }

    /// @dev True while `user`'s Endorser vote is locked: it was cast at or before the latest seating of its
    ///      candidate (at most SUPPORT_LOCK_PERIOD ago) and after the seating before that one, so a vote is locked
    ///      by one seating only. There is no list of backers, so this is checked per holder.
    function _supportLocked(address user) private view returns (bool) {
        address candidate = endorserVotes[user];
        uint256 until = supportLockedUntil[candidate];
        if (block.timestamp >= until) return false;
        uint256 end = endorserVotedAt[user] + SUPPORT_LOCK_PERIOD;
        return end <= until && end > _earlierSupportLock[candidate];
    }

    /// @notice Tokens that can still back a new funding ballot (balance minus the active funding lock).
    function freeTokensForFunding(address user) public view returns (uint256) {
        uint256 bal = balanceOf(user);
        uint256 req = (block.timestamp < tokenUnlockTimeForFundingVote[user])
            ? lockedBalanceForFundingVote[user]
            : 0;
        return bal > req ? bal - req : 0;
    }

    /// @dev What `user` contributes to totalLockedTokens: the larger of the two stored locks.
    function _lockedMax(address user) private view returns (uint256) {
        uint256 c = lockedBalanceForCeoVote[user];
        uint256 f = lockedBalanceForFundingVote[user];
        return c > f ? c : f;
    }

    /// @dev Moves totalLockedTokens from the holder's contribution before a change to the one after it.
    function _retotal(uint256 before, address user) private {
        uint256 afterMax = _lockedMax(user);
        if (afterMax > before) totalLockedTokens += afterMax - before;
        else if (afterMax < before) totalLockedTokens -= before - afterMax;
    }


    IWhitelistManager public whitelistManager;

    // --- External Contracts & Feeds ---
    address public treasuryOwner;
    /// @notice The BuybackManager: the only address whose burns are recorded as buy-backs (burnForBuyback). Fixed at
    ///         deployment.
    address public immutable buybackWallet;

    // --- Constants for Fees & Thresholds ---
    /// @notice Fee of a funding request in USD (18 decimals); the FundingManagerContract reads it here.
    uint256 public constant FUNDING_REQUEST_FEE = 200 * 1e18; // $200
    /// @notice Lowest INV/USD TWAP (18 decimals) at which fees and eligibility are calculated.
    uint256 public immutable MIN_VALID_PRICE;
    uint256 public constant TOKEN_LOCK_DURATION = 73 hours;
    bytes32 public constant DELEGATE_VP_TYPEHASH =
        keccak256("DelegateVP(address delegatee,uint256 nonce,uint256 deadline)");

    mapping(address => uint256) private _nonces;

    // --- Endorser support (kept here because every transfer updates it) ---
    mapping(address => address) public endorserVotes; // voter => candidate
    // Independent support weights for endorsers, separate from delegation
    mapping(address => uint256) public endorserSupport;
    // Track last recorded voter weight to adjust support when changing votes
    mapping(address => uint256) public endorserVoterWeight;
    /// @notice How long the support behind a candidate stays locked after it takes a seat.
    uint256 public constant SUPPORT_LOCK_PERIOD = 30 days;
    /// @notice Candidate => end of the lock on the support it had when it last took a seat.
    mapping(address => uint256) public supportLockedUntil;
    /// @dev candidate => supportLockedUntil as it was before the latest seating (0: seated once).
    mapping(address => uint256) private _earlierSupportLock;
    /// @notice When each holder last cast its Endorser vote.
    mapping(address => uint256) public endorserVotedAt;

    // --- State Variables for Rate-Limiting & Token-Locking ---
    mapping(address => uint256) public recentVoteTimestamps;
    
    // --- State Variables for Vote-Specific Locking ---
    mapping(address => uint256) public tokenUnlockTimeForCeoVote;
    mapping(address => uint256) public tokenUnlockTimeForFundingVote;
    mapping(address => uint256) public lockedBalanceForCeoVote;
    mapping(address => uint256) public lockedBalanceForFundingVote;
    mapping(address => address) public votingDelegate;

    /// @notice Most wallets the non-voting list may hold.
    uint256 public constant MAX_NON_VOTING_WALLETS = 100;
    /// @notice True for the wallets listed at deployment (they hold unsold and unvested INV); the list never changes.
    ///         Such a wallet cannot be the holder of an E-CEO or funding ballot, cannot be named as a proxy and cannot
    ///         back an Endorser candidate. It can still hold, transfer, pay fees and burn. INV it transfers to another
    ///         wallet counts normally there.
    mapping(address => bool) public isNonVoting;

    /// @notice INV a wallet must keep for its governance role (the Endorser bar while seated). Set only by the
    ///         GovernanceManager, which tracks the reasons for it. It may exceed the balance: then nothing can leave.
    mapping(address => uint256) public governanceLock;

    /// @notice Weighted-average acquisition timestamp of each holder's balance. When tokens arrive, the balance
    ///         already held counts as at most MATURATION_PERIOD old.
    mapping(address => uint256) public balanceAge;
    /// @notice Seconds a balance takes to reach the maximum voting rate, read from the funding manager at deployment.
    uint256 public immutable MATURATION_PERIOD;

    // --- Supply Tracking ---
    // Running total of tokens locked by voting snapshots (sum of lockedBalanceRequirement for active locks)
    uint256 public totalLockedTokens;

    // --- Hooks required by ExchangeManager ---
    function _totalSupply() internal view override returns (uint256) {
        return totalSupply();
    }

    // Vesting removed: no vested-supply hook required.

    function _minPrice() internal view override returns (uint256) {
        return MIN_VALID_PRICE;
    }

    function _getTotalTokensLocked() internal view override returns (uint256) {
        return totalLockedTokens;
    }

    /// @notice Voting weight of `account`: always its own full balance (no ERC20-style delegation).
    function getVotes(address account) public view returns (uint256) {
        return balanceOf(account);
    }

    /// @dev Hooks that only the GovernanceManager may call.
    function _onlyGovernance() internal view {
        if (msg.sender != address(governance)) revert Errors.OnlyGovernance();
    }

    // --- Events ---
    // Events are declared in EventLib.sol

    /// @dev No deployment may accept a price round older than this.
    uint256 internal constant MAX_PRICE_AGE_LIMIT = 7 days;

    /// @notice Deployment settings; fixed for the life of the contract.
    /// @param minValidPrice Lowest INV/USD TWAP (18 decimals) accepted for fee and eligibility calculations.
    /// @param maxPriceAge Oldest accepted age in seconds of the latest feed round.
    /// @param yearlyMintCapBps Cap on INV minted after deployment per 365-day year, in bps of the initial supply.
    /// @param conversionFeeBps Share of INV minted by a conversion that goes to the treasury, in bps (max 1000).
    struct DaoConfig {
        uint256 minValidPrice;
        uint256 maxPriceAge;
        uint256 yearlyMintCapBps;
        uint256 conversionFeeBps;
    }

    /**
     * @dev Initializes all parent contracts and sets up initial DAO state. `_governance` is the GovernanceManager and
     *      `_buybackManager` the BuybackManager, both deployed first; their setDao must be called afterwards.
     *      `_nonVotingWallets` is the fixed list behind isNonVoting: at most MAX_NON_VOTING_WALLETS, no zero or
     *      repeated address, may be empty.
     */
    constructor(
        address _priceFeedAddress,
        address _treasuryOwner,
        address _invUsdToken,
        address _whitelistManager,
        address _fundingManager,
        address _governance,
        address _buybackManager,
        DaoConfig memory cfg,
        address[] memory _nonVotingWallets
    )
        ERC20("INVTRON", "INV")
        EIP712("INVTRON", "1")
        ExchangeManager(_governance)
    {
        if (cfg.minValidPrice == 0 || cfg.maxPriceAge == 0 || cfg.maxPriceAge > MAX_PRICE_AGE_LIMIT || cfg.yearlyMintCapBps == 0 || cfg.yearlyMintCapBps > 10000 || cfg.conversionFeeBps > MAX_CONVERSION_FEE_BPS) revert Errors.InvalidSettings();
        if (
            _priceFeedAddress == address(0) || _treasuryOwner == address(0) || _invUsdToken == address(0) ||
            _whitelistManager == address(0) || _fundingManager == address(0) || _governance == address(0) ||
            _buybackManager == address(0)
        ) revert Errors.ZeroAddress();
        // Catches a wallet address passed where a contract belongs. The treasury may be a wallet.
        if (
            _priceFeedAddress.code.length == 0 || _invUsdToken.code.length == 0 || _whitelistManager.code.length == 0 ||
            _fundingManager.code.length == 0 || _governance.code.length == 0 || _buybackManager.code.length == 0
        ) revert Errors.InvalidAddress();
        buybackWallet = _buybackManager;
        MIN_VALID_PRICE = cfg.minValidPrice;
        maxPriceAge = cfg.maxPriceAge;
        yearlyMintCapBps = cfg.yearlyMintCapBps;
        conversionFeeBps = cfg.conversionFeeBps;
        deployedAt = block.timestamp;
        invUsdToken = InvUsdToken(_invUsdToken);
        whitelistManager = IWhitelistManager(_whitelistManager);
        fundingManager = IFundingManager(_fundingManager);
        MATURATION_PERIOD = IFundingManager(_fundingManager).MATURATION_PERIOD();

        // The price is read now: the GovernanceManager fixes each initial Endorser's INV bar from it in setDao
        // (the constructor reverts without one).
        priceFeed = AggregatorV3Interface(_priceFeedAddress);
        lastPrice = _invUsdPrice();
        lastPriceAt = block.timestamp;

        // Set external feeds
        treasuryOwner = _treasuryOwner;

        if (_nonVotingWallets.length > MAX_NON_VOTING_WALLETS) revert Errors.InvalidNonVotingList();
        for (uint256 i = 0; i < _nonVotingWallets.length; i++) {
            address wallet = _nonVotingWallets[i];
            if (wallet == address(0) || isNonVoting[wallet]) revert Errors.InvalidNonVotingList();
            isNonVoting[wallet] = true;
            emit EventLib.NonVotingWalletListed(wallet);
        }

        // Mint initial governance token supply (1 billion tokens as per white paper)
        _mint(msg.sender, INITIAL_SUPPLY);
    }

    // --- Hooks for GovernanceManager ---

    /// @notice One CEO ballot: checks that `caller` may vote for `tokenHolder`, then locks the holder's whole balance
    ///         for TOKEN_LOCK_DURATION, and at least until `minUnlock` (the latest time the election can still be
    ///         open). The lock only moves later and does not bar a ballot in a later election: elections run one at a
    ///         time and the GovernanceManager takes one ballot per holder in each. Returns the holder and the ballot's
    ///         weight. GovernanceManager only.
    function prepareCeoBallot(address caller, address tokenHolder, uint256 minUnlock)
        external
        returns (address voter, uint256 power)
    {
        _onlyGovernance();
        _requireVoting(tokenHolder);
        // Drop expired locks before a new unlock time is set, so they are not carried forward.
        _clearExpiredLocks(tokenHolder);
        (voter, power) = VotingLib.prepareDelegatedVote(
            votingDelegate,
            tokenUnlockTimeForCeoVote, // Use CEO-specific unlock time
            recentVoteTimestamps,
            getVotes,
            TOKEN_LOCK_DURATION,
            caller,
            tokenHolder
        );
        if (tokenUnlockTimeForCeoVote[voter] < minUnlock) tokenUnlockTimeForCeoVote[voter] = minUnlock;
        // A lock still running from an earlier election covers no more than `power`: locked INV cannot have left.
        uint256 before = _lockedMax(voter);
        lockedBalanceForCeoVote[voter] = power;
        _retotal(before, voter);
    }

    /// @notice Cancel the pending feed proposal after the Endorser majority voted so. GovernanceManager only.
    function cancelPendingFeed(uint256 cancelVotes) external {
        _onlyGovernance();
        _cancelFeed(pendingFeed, cancelVotes);
    }

    /// @notice The Endorsers passed a feed proposal (the seat is empty or the current feed is dead): make it the
    ///         pending one, on the emergency delay. Reverts FeedProposalPending while another is stored, and as
    ///         proposePriceFeed does for a feed that cannot be read. GovernanceManager only.
    function proposeFeedByEndorsers(address newFeed) external {
        _onlyGovernance();
        _proposeFeedByEndorsers(newFeed);
    }

    /// @notice The E-CEO's term ended: drop its pending feed proposal, if any (one the Endorsers made stays). With `newTerm` (a successor took
    ///         office) the successor may also propose at once. GovernanceManager only.
    function endFeedTerm(uint256 cancelVotes, bool newTerm) external {
        _onlyGovernance();
        address feed = pendingFeed;
        if (feed != address(0) && !pendingFeedByEndorsers) {
            _clearPendingFeed();
            emit EventLib.PriceFeedProposalCancelled(feed, cancelVotes);
        }
        if (newTerm) delete nextFeedProposalAt;
    }

    /// @notice Balances of several wallets in one call.
    function balancesOf(address[] calldata accounts) external view returns (uint256[] memory values) {
        values = new uint256[](accounts.length);
        for (uint256 i = 0; i < accounts.length; i++) values[i] = balanceOf(accounts[i]);
    }

    /// @notice endorserSupport of several candidates in one call.
    function supportsOf(address[] calldata candidates) external view returns (uint256[] memory values) {
        values = new uint256[](candidates.length);
        for (uint256 i = 0; i < candidates.length; i++) values[i] = endorserSupport[candidates[i]];
    }

    /// @notice Set the INV `account` must keep for its governance role (0 releases it). GovernanceManager only.
    function setGovernanceLock(address account, uint256 amount) external {
        _onlyGovernance();
        governanceLock[account] = amount;
    }

    /// @notice `holder` took a role that bars delegating to others: delete its voting proxy, if it has one (emits
    ///         VotingDelegateRevoked). GovernanceManager only.
    function clearVotingDelegate(address holder) external {
        _onlyGovernance();
        if (votingDelegate[holder] != address(0)) _clearDelegate(holder);
    }

    /// @notice `candidate` took a seat: lock, for SUPPORT_LOCK_PERIOD, the votes backing it that were cast since its
    ///         previous seating. Reverts SupportLockActive while the previous lock still runs, so a candidate cannot
    ///         take a seat again before then. GovernanceManager only.
    function lockSupport(address candidate) external {
        _onlyGovernance();
        uint256 earlier = supportLockedUntil[candidate];
        if (block.timestamp < earlier) revert Errors.SupportLockActive();
        _earlierSupportLock[candidate] = earlier;
        supportLockedUntil[candidate] = block.timestamp + SUPPORT_LOCK_PERIOD;
    }

    // --- Manager hooks for FundingManagerContract ---
    /// @notice INV/USD price (18 decimals): 1-hour TWAP of the Chainlink feed.
    function getLatestUsdPrice() external view returns (int) {
        return _invUsdPrice();
    }

    /// @notice Reference price (18 decimals) of the buy-back purchases: the lower of the 1-hour TWAP and the latest
    ///         round of the price feed, because the average is too high for up to an hour after a sudden fall. Reverts
    ///         whenever getLatestUsdPrice does.
    function buybackReferencePrice() external view returns (uint256) {
        int average = _invUsdPrice();
        int latest = PriceLib.getLatest(priceFeed);
        return uint256(latest < average ? latest : average);
    }

    function prepareFundingVote(address caller, address tokenHolder) external returns (address voter) {

        if (msg.sender != address(fundingManager)) revert Errors.OnlyFundingManager();
        _requireVoting(tokenHolder);
        // Drop expired locks before a new unlock time is set, so they are not carried forward.
        _clearExpiredLocks(tokenHolder);
        (voter, ) = VotingLib.prepareDelegatedVote(
            votingDelegate,
            tokenUnlockTimeForFundingVote, // Use funding-specific unlock time
            recentVoteTimestamps,
            getVotes,
            TOKEN_LOCK_DURATION,
            caller,
            tokenHolder
        );
    }

    /// @dev Locks the whole balance of `voter` for funding until TOKEN_LOCK_DURATION after now. The same
    ///      tokens back a ballot on every open request, so the lock covers the full balance and its end
    ///      only moves later. A delegate whose own power backs a ballot gets the same lock here, so
    ///      delegated power cannot be voted and then transferred away. `minUnlock` is the latest time the
    ///      request can still be open (anti-sniping extensions included), so the lock outlasts the vote.
    function lockTokensForFunding(address voter, uint256 minUnlock) external {
        if (msg.sender != address(fundingManager)) revert Errors.OnlyFundingManager();
        _clearExpiredLocks(voter);
        uint256 newUnlock = block.timestamp + TOKEN_LOCK_DURATION;
        if (minUnlock > newUnlock) newUnlock = minUnlock;
        if (tokenUnlockTimeForFundingVote[voter] < newUnlock) tokenUnlockTimeForFundingVote[voter] = newUnlock;
        uint256 bal = balanceOf(voter);
        if (bal == 0) revert Errors.TokensLocked();
        uint256 before = _lockedMax(voter);
        lockedBalanceForFundingVote[voter] = bal;
        _retotal(before, voter);
    }

    function getDelegate(address voter) external view returns (address) {
        return votingDelegate[voter];
    }

    /// @notice Burn your own INV. Emits only the ERC20 Transfer event; it is not a buy-back record.
    /// @dev Locked tokens cannot be burned (the normal transfer lock applies).
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    /// @notice Burn INV of the BuybackManager as a recorded buy-back for an Executed funding request. Only the
    ///         BuybackManager (buybackWallet) may call, with the INV it has just bought.
    function burnForBuyback(uint256 requestId, uint256 amount) external {
        if (msg.sender != buybackWallet) revert Errors.OnlyBuybackWallet();
        if (requestId >= fundingManager.nextFundingRequestId()) revert Errors.InvalidFundingId();
        if (fundingManager.fundingStatus(requestId) != uint8(ProposalLib.ProposalStatus.Executed)) {
            revert Errors.FundingRequestNotExecuted();
        }
        if (amount == 0) revert Errors.ZeroAmount();
        _burn(msg.sender, amount);
        emit EventLib.BuybackBurned(requestId, msg.sender, amount);
    }

    function mintGovByManager(address to, uint256 amount) external {
        if (msg.sender != address(fundingManager)) revert Errors.OnlyFundingManager();
        if (to == address(0) || amount == 0) return; // safe no-op
        _mintCapped(to, amount);
    }

    function mintInvUsdByManager(address to, uint256 amount) external {
        if (msg.sender != address(fundingManager)) revert Errors.OnlyFundingManager();
        invUsdToken.mint(to, amount);
    }

    /// @notice Open the conversions of an executed request. FundingManagerContract only.
    /// @param dailyPercent The request's daily limit in percent of `amount`, taken when it was submitted.
    function seedExchangeRemaining(uint256 id, uint256 amount, uint256 dailyPercent) external {
        if (msg.sender != address(fundingManager)) revert Errors.OnlyFundingManager();
        remainingToExchange[id] = amount;
        outstandingInvUsd += amount; // once per request: it is executed once
        fundedAmount[id] = amount;
        uint256 limit = (amount * dailyPercent) / 100;
        dailyExchangeLimit[id] = limit;
        emit EventLib.DailyLimitSet(id, limit);
    }

    /// @notice The E-CEO and the Endorsers both approved: hold the daily limit of `requestId` at 1% of its funded
    ///         amount (`braked` true), or give it back its own limit. GovernanceManager only.
    function setExchangeBrake(uint256 requestId, bool braked) external {
        _onlyGovernance();
        exchangeBraked[requestId] = braked;
        emit EventLib.DailyLimitSet(requestId, _dailyLimit(requestId));
    }

    /// @notice Take a fee (funding request, application) in INV from `from`: half goes to the treasury, half is burned.
    ///         Fees are non-refundable. FundingManagerContract and GovernanceManager only; each passes its own caller as
    ///         `from`.
    function collectInvFee(address from, uint256 amount) external {
        if (msg.sender != address(fundingManager) && msg.sender != address(governance)) revert Errors.OnlyFundingManager();
        _payFee(from, amount);
    }

    /// @dev Fees come out of unlocked tokens only. A balance that would cover the fee but is
    ///      vote-locked reverts FeeNeedsUnlockedTokens instead of the generic TokensLocked.
    ///      Of an odd amount the extra unit goes to the treasury. The burned half does not touch the yearly mint cap,
    ///      which is a share of the initial supply.
    function _payFee(address from, uint256 amount) internal {
        _spendAllowance(from, address(this), amount);
        if (amount > freeHeadroomTokens(from) && amount <= balanceOf(from)) {
            revert Errors.FeeNeedsUnlockedTokens();
        }
        uint256 burned = amount / 2;
        address treasury = treasuryOwner;
        _transfer(from, treasury, amount - burned);
        _burn(from, burned);
        emit EventLib.FeePaid(from, treasury, amount - burned, burned);
    }

    // --- Role Management & Applications ---

    /// @notice Update the address that collects the treasury's half of the application fees and the conversion fee.
    /// @param newOwner The new treasury address.
    function setTreasuryOwner(address newOwner) external onlyCeoNoHandover {
        if (newOwner == address(0)) revert Errors.TreasuryOwnerZero();
        emit EventLib.TreasuryOwnerSet(treasuryOwner, newOwner);
        treasuryOwner = newOwner;
    }

    // Note: vesting accounting fully removed.


    // --- Endorser Leaderboard ---

    /// @notice Vote for an endorser candidate using the caller's voting power.
    /// @dev Backing a candidate implies a lock: if it takes a seat (anyone may call `challengeEndorser`) while this
    ///      vote stands, then for SUPPORT_LOCK_PERIOD from that moment the vote cannot be moved or recast and the
    ///      backing INV cannot be transferred, burned or paid as a fee. INV received during the lock adds to the
    ///      backing weight and is locked with it. The lock runs to its end even if the candidate leaves the seat; the
    ///      candidate cannot take a seat again before then. A vote is locked by one seating only: the first after it
    ///      was cast. A later seating does not lock it again unless it is recast.
    /// @param candidate Address of the candidate being supported.
    function voteForEndorser(address candidate) external {
        if (msg.sender == candidate) revert Errors.SelfVoting();
        _requireVoting(msg.sender);
        (bool registered, ) = governance.endorserCandidates(candidate);
        if (!registered) revert Errors.CandidateNotRegistered();
        if (_supportLocked(msg.sender)) revert Errors.SupportLocked();
        endorserVotedAt[msg.sender] = block.timestamp;
        uint256 weight = EndorserLib.voteForCandidate(
            endorserVotes,
            msg.sender,
            candidate,
            balanceOf,
            endorserSupport,
            endorserVoterWeight
        );
        // No delegation occurs here; endorsement support is tracked separately
        emit EndorserLib.EndorserVoteChanged(msg.sender, candidate, weight);
    }

    function nonces(address owner) external view returns (uint256) {
        return _nonces[owner];
    }

    function _useNonce(address owner) internal returns (uint256 current) {
        current = _nonces[owner];
        _nonces[owner] = current + 1;
    }

    /// @notice Delegate voting power using an EIP-712 signature.
    /// @param delegatee Address receiving the voting power.
    /// @param nonce Current nonce of the signer.
    /// @param deadline Expiration time of the signature.
    /// @param v Signature parameter v.
    /// @param r Signature parameter r.
    /// @param s Signature parameter s.
    function delegateVPbySig(
        address delegatee,
        uint256 nonce,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (block.timestamp > deadline) revert Errors.SignatureExpired();

        // Pre-recover signer for the lock check (do not consume nonce here)
        bytes32 structHash = keccak256(abi.encode(DELEGATE_VP_TYPEHASH, delegatee, nonce, deadline));
        address signer = ECDSA.recover(_hashTypedDataV4(structHash), v, r, s);

        bool isCeoLocked = block.timestamp < tokenUnlockTimeForCeoVote[signer];
        bool isFundingLocked = block.timestamp < tokenUnlockTimeForFundingVote[signer];
        if (isCeoLocked || isFundingLocked) revert Errors.TokensLocked();

        // Enforce delegation restrictions for vote-by-proxy mapping as well
        _enforceDelegationRestrictions(signer, delegatee);

        // Proceed with existing flow; DelegateLib will consume nonce
        DelegateLib.delegateBySig(
            votingDelegate,
            DELEGATE_VP_TYPEHASH,
            _hashTypedDataV4,
            _useNonce,
            delegatee,
            nonce,
            deadline,
            v,
            r,
            s
        );
    }

    /// @notice Revoke your voting proxy at any time, even while your tokens are locked. Affects only future ballots.
    function revokeVotingDelegate() external {
        _clearDelegate(msg.sender);
    }

    function _clearDelegate(address holder) private {
        address previous = votingDelegate[holder];
        delete votingDelegate[holder];
        emit EventLib.VotingDelegateRevoked(holder, previous);
    }

    /// @notice Clear your expired voting lock to restore full transferability.
    function unlockYourTokens() external {
        _clearExpiredLocks(msg.sender);
    }

    function _clearExpiredLocks(address user) internal {
        uint256 before = _lockedMax(user);
        if (block.timestamp >= tokenUnlockTimeForCeoVote[user]) lockedBalanceForCeoVote[user] = 0;
        if (block.timestamp >= tokenUnlockTimeForFundingVote[user]) lockedBalanceForFundingVote[user] = 0;
        _retotal(before, user);
    }

    // --- Helpers ---

    /// @notice Calculate the total amount of tokens currently locked for voting.
    /// @dev Running counter updated on vote snapshots and on expiries observed during transfers.
    ///      Vote locks only: the governance lock is not counted.
    function getTotalTokensLocked() public view returns (uint256 total) {
        return totalLockedTokens;
    }

    // Intentionally no on-chain enumeration of holders; totals update lazily on activity.

    /// @notice Return the number of tokens currently in circulation.
    /// @dev Circulating supply excludes tokens locked by voting snapshots. Vote locks only: tokens held by the
    ///      governance lock are counted as circulating.
    function getCirculatingSupply() external view returns (uint256) {
        return totalSupply() - totalLockedTokens;
    }
    
    // --- Required Multi-Inheritance Overrides ---

    function _feeRecipient() internal view override returns (address) {
        return treasuryOwner;
    }

    function _mintRaw(address account, uint256 amount) internal override {
        _mint(account, amount);
    }

    function _update(address from, address to, uint256 amount) internal override {
        uint256 oldFrom;
        uint256 oldTo;

        if (from != address(0)) {
            oldFrom = balanceOf(from);
            // Lazily clear expired locks from totals only; voting power stays decoupled.
            _clearExpiredLocks(from);
        }
        if (to != address(0)) {
            oldTo = balanceOf(to);
        }

        if (from != address(0)) {
            // While locked, only the excess over the required minimum can be spent.
            // The locks overlap, so the largest active one binds.
            uint256 totalRequired = _transferLock(from);
            if (totalRequired > 0) {
                // Disallow spending from the locked portion
                uint256 allowed = oldFrom > totalRequired ? oldFrom - totalRequired : 0;
                if (amount > allowed) revert Errors.TokensLocked();
            }
        }

        super._update(from, to, amount);

        // If a voter previously supported an endorser, reduce their recorded
        // support when their balance decreases due to a transfer/burn.
        if (from != address(0)) {
            uint256 newFrom = balanceOf(from);
            if (newFrom < oldFrom) {
                uint256 delta = oldFrom - newFrom;
                address supported = endorserVotes[from];
                if (supported != address(0)) {
                    uint256 prevWeight = endorserVoterWeight[from];
                    uint256 reduce = delta > prevWeight ? prevWeight : delta;
                    if (reduce > 0) {
                        endorserVoterWeight[from] = prevWeight - reduce;
                        uint256 prevSupport = endorserSupport[supported];
                        endorserSupport[supported] = prevSupport >= reduce ? (prevSupport - reduce) : 0;
                        // convenience tracker not updated here to save code size
                    }
                }
            }
        }

        if (from != address(0)) {
            uint256 newFrom = balanceOf(from);
            if (newFrom == 0) {
                balanceAge[from] = 0;
            }
        }
        if (to != address(0)) {
            uint256 newTo = balanceOf(to);
            if (newTo > oldTo) {
                uint256 inc = newTo - oldTo;
                uint256 prevAge = balanceAge[to];
                // Time held beyond the maturation period is not banked, or it would mature the new tokens.
                if (block.timestamp - prevAge > MATURATION_PERIOD) prevAge = block.timestamp - MATURATION_PERIOD;
                // weighted-average age of incoming balance
                balanceAge[to] = (prevAge * oldTo + block.timestamp * inc) / newTo;

                // If receiver previously supported an endorser, increase their recorded support
                address supportedTo = endorserVotes[to];
                if (supportedTo != address(0)) {
                    endorserVoterWeight[to] += inc;
                    endorserSupport[supportedTo] += inc;
                    // convenience tracker not updated here to save code size
                }
            }
        }
    }

    /// @notice Same as getVotes; there are no checkpoints, the block argument is ignored.
    function getPastVotes(address account, uint256) public view returns (uint256) {
        return balanceOf(account);
    }

    // getPastTotalSupply removed to reduce code size

    function _enforceDelegationRestrictions(address delegator, address delegatee) internal view {
        // Always allow returning to self (delegatee == self or address(0))
        if (delegatee == delegator || delegatee == address(0)) return;
        // E-CEO candidates, the E-CEO and Endorsers cannot delegate to others
        (bool ceoRole, bool seated) = governance.rolesOf(delegator);
        if (ceoRole) revert Errors.CeoCannotDelegateToOthers();
        if (seated) revert Errors.EndorserCannotDelegateToOthers();
        // A listed wallet cannot be named as a proxy, so it never casts a ballot for another holder.
        _requireVoting(delegatee);
    }

    /// @dev Reverts for a wallet on the non-voting list.
    function _requireVoting(address account) private view {
        if (isNonVoting[account]) revert Errors.NonVotingWallet();
    }
}
