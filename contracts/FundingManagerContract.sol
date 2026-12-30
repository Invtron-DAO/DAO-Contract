// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "./libraries/ProposalLib.sol";
import "./libraries/EventLib.sol";
import "./libraries/Errors.sol";
import "./libraries/FundingLib.sol";
import "./interfaces/IWhitelistManager.sol";
import "./interfaces/IInvtronDao.sol";
import "./interfaces/IGovernanceManager.sol";

/**
 * @title FundingManagerContract
 * @notice Standalone manager for funding requests, connected to INVTRON_DAO similar to WhitelistManager.
 * @dev Holds funding state and voting-specific storage; calls back into DAO for locks, pricing and mints.
 *
 *      Holder voting is open: during the 72-hour voting window a ballot's power and direction
 *      are public and counted as soon as it is cast.
 *      A request passes when, after the deadline: for > against, the raised amount
 *      (for - against, clamped to the hard cap) reaches the soft cap, and at least
 *      `minForVoters` distinct addresses voted in favour.
 *
 *      Early ballots earn more: a ballot's reward share is fixed when it is cast, by the time since
 *      the holder vote opened (100% in the first 24 hours, 75% in the next 24, 50% after that).
 */
contract FundingManagerContract {
    using FundingLib for FundingLib.State;

    // --- DAO wiring ---
    address public dao;
    /// @notice The DAO's GovernanceManager, read at setDao: who is E-CEO and who is an Endorser.
    IGovernanceManager public governance;

    // --- Config ---
    uint256 public constant VOTING_PERIOD = 72 hours;
    /// @notice Time after the voting deadline in which the E-CEO may release or reject a passed request. It does not run while
    ///         no E-CEO can act (GovernanceManager.releasePause).
    uint256 public constant RELEASE_WINDOW = 7 days;
    /// @notice Length of each early-vote reward stage, counted from the start of the holder vote.
    uint256 public constant REWARD_STAGE = 24 hours;
    /// @notice Reward share, in percent, of a ballot cast in the first stage, the second, and later.
    uint256 public constant FIRST_STAGE_SHARE_PCT = 100;
    uint256 public constant SECOND_STAGE_SHARE_PCT = 75;
    uint256 public constant LATE_SHARE_PCT = 50;
    /// @dev Constructor bounds: GovernanceManager.MAX_ACTIVE_ENDORSERS (a higher floor could never be reached) and
    ///      the longest maturation any deployment may set.
    uint256 private constant MAX_ENDORSERS = 50;
    uint256 private constant MAX_MATURATION_PERIOD = 3650 days;
    /// @notice Deployment settings; all fixed for the life of the contract.
    /// @param minForVoters Minimum distinct in-favour voters for a request to pass (200 on mainnet).
    /// @param endorserVotesForFundingPass Floor of the Endorser votes that open a request for voting (14 on mainnet);
    ///        opening also needs more than half of the eligible Endorsers.
    /// @param baseRateBps Voting-value rate of a fresh balance, in basis points (5 = 0.05%).
    /// @param maxRateBps Voting-value rate of a matured balance, in basis points (50 = 0.5%).
    /// @param maturationPeriod Seconds a balance takes to reach the maximum rate (360 days).
    /// @param poddSharePct PoDD reward as a percentage of the vote value (22).
    /// @param minSoftCap Smallest soft cap, USD(6), a request may set ($1,000 on mainnet).
    /// @param minCountedHoldingUsd Least INV holding, valued in USD(6) at the ballot's price, for an address to count
    ///        toward `minForVoters`, whatever its holding time (at least $500 on mainnet). Not zero.
    /// @param minDaoShareBps Smallest share of a startup, in basis points, the DAO may get for its money (500 = 5% on
    ///        mainnet). Not zero.
    /// @param maxDaoShareBps Largest share, in basis points (1,000 = 10% on mainnet). See `createFundingRequest`.
    struct FundingConfig {
        uint256 minForVoters;
        uint256 endorserVotesForFundingPass;
        uint256 baseRateBps;
        uint256 maxRateBps;
        uint256 maturationPeriod;
        uint256 poddSharePct;
        uint256 minCountedHoldingUsd;
        uint256 minSoftCap;
        uint256 minDaoShareBps;
        uint256 maxDaoShareBps;
    }

    uint256 public immutable minForVoters;
    /// @notice Floor of the Endorser votes that open a funding request (also needs a majority of eligible Endorsers).
    uint256 public immutable ENDORSER_VOTES_FOR_FUNDING_PASS;
    uint256 public immutable BASE_RATE_BPS;
    uint256 public immutable MAX_RATE_BPS;
    uint256 public immutable MATURATION_PERIOD;
    uint256 public immutable PODD_SHARE_PCT;
    /// @notice Least INV holding, in USD(6), for an address to count as a voter. Does not affect its vote's weight.
    uint256 public immutable MIN_COUNTED_HOLDING_USD;
    uint256 public immutable MIN_SOFT_CAP;
    /// @notice Range of the DAO's share of a startup, in basis points: the amount raised divided by the valuation. The soft
    ///         cap must give at least the smallest share, the hard cap at most the largest.
    uint256 public immutable MIN_DAO_SHARE_BPS;
    uint256 public immutable MAX_DAO_SHARE_BPS;

    // --- Core State ---
    FundingLib.State internal _fundingState;

    // --- In-favour voter count ---
    /// @notice Distinct addresses that voted in favour (holders, and the delegates who cast for them).
    mapping(uint256 => uint256) public forVoterCount;
    /// @notice Distinct addresses (for or against) whose own leg counted on the request.
    mapping(uint256 => uint256) public totalVoterCount;
    mapping(uint256 => mapping(address => bool)) internal _countedFor;

    // --- Vote tracking state (funding-specific) ---
    /// @dev True once an address has a ballot, or has cast one for a holder; blocks a second ballot.
    mapping(uint256 => mapping(address => bool)) public fundingUsersVoted;
    /// @dev Direction of a holder's ballot; meaningful only if `hasBallot(id, holder)`.
    mapping(uint256 => mapping(address => bool)) public fundingUserVoteChoice;
    mapping(uint256 => mapping(address => uint256)) public votingPowerAtVote;     // USD(6) base portion
    mapping(uint256 => mapping(address => uint256)) public delegateePowerAtVote;  // USD(6) delegated portion
    mapping(uint256 => mapping(address => address)) public delegateAtVote;        // caster, if not the holder
    mapping(uint256 => mapping(address => uint256)) public priceAtVote;           // oracle price (18d) at vote
    /// @notice Share, in percent, of the reward that `holder`'s ballot earns, for the holder and any delegate (0 if no ballot).
    mapping(uint256 => mapping(address => uint256)) public rewardShareAtVote;
    mapping(uint256 => mapping(address => bool)) public rewardClaimed;
    /// @dev The holder whose ballot carried a delegate's own power on a request (0 if none).
    mapping(uint256 => mapping(address => address)) public ownPowerHolder;
    /// @dev True once a delegate has claimed the reward for its own power on a request.
    mapping(uint256 => mapping(address => bool)) public delegateRewardClaimed;
    /// @notice True if the E-CEO rejected the request. Its status is Vetoed, as for a lapsed release window.
    mapping(uint256 => bool) public fundingRejected;

    /// @notice Address that deployed this contract; the only one allowed to call setDao.
    address public immutable deployer;

    event DaoSet(address indexed dao);

    constructor(FundingConfig memory cfg) {
        deployer = msg.sender;
        if (cfg.minForVoters == 0) revert Errors.InvalidMinForVoters();
        if (
            cfg.endorserVotesForFundingPass == 0 || cfg.endorserVotesForFundingPass > MAX_ENDORSERS
                || cfg.baseRateBps == 0 || cfg.baseRateBps > cfg.maxRateBps || cfg.maxRateBps > 10000
                || cfg.maturationPeriod == 0 || cfg.maturationPeriod > MAX_MATURATION_PERIOD
                || cfg.poddSharePct == 0 || cfg.poddSharePct > 100
                || cfg.minCountedHoldingUsd == 0 || cfg.minSoftCap == 0
                || cfg.minDaoShareBps == 0 || cfg.minDaoShareBps > cfg.maxDaoShareBps || cfg.maxDaoShareBps > 10000
        ) revert Errors.InvalidSettings();
        minForVoters = cfg.minForVoters;
        ENDORSER_VOTES_FOR_FUNDING_PASS = cfg.endorserVotesForFundingPass;
        BASE_RATE_BPS = cfg.baseRateBps;
        MAX_RATE_BPS = cfg.maxRateBps;
        MATURATION_PERIOD = cfg.maturationPeriod;
        PODD_SHARE_PCT = cfg.poddSharePct;
        MIN_COUNTED_HOLDING_USD = cfg.minCountedHoldingUsd;
        MIN_SOFT_CAP = cfg.minSoftCap;
        MIN_DAO_SHARE_BPS = cfg.minDaoShareBps;
        MAX_DAO_SHARE_BPS = cfg.maxDaoShareBps;
    }

    // --- One-time DAO setter ---
    /// @notice One-time wiring of the DAO address. Deployer only.
    function setDao(address _dao) external {
        if (msg.sender != deployer) revert Errors.OnlyDeployer();
        if (dao != address(0)) revert Errors.DaoAlreadySet();
        if (_dao == address(0)) revert Errors.DaoAddressZero();
        dao = _dao;
        governance = IGovernanceManager(IInvtronDao(_dao).governance());
        emit DaoSet(_dao);
    }

    // --- Internal guards ---
    function _onlyCeo() internal view {
        if (msg.sender != governance.currentCeo()) revert Errors.OnlyCeo();
    }

    /// @dev The sitting E-CEO, and not while an elected successor waits for activation.
    function _onlyCeoNoHandover() internal view {
        _onlyCeo();
        if (governance.electedCeo() != address(0)) revert Errors.CeoHandoverFreeze();
    }

    /// @dev True once more than RELEASE_WINDOW has passed since the voting deadline, not counting the time in which no
    ///      E-CEO could act. Never true during such a period. Only for a request whose voting is over.
    function _releaseLapsed(uint256 deadline) internal view returns (bool) {
        (uint256 paused, bool pausedNow) = governance.releasePause(deadline);
        return !pausedNow && block.timestamp - deadline - paused > RELEASE_WINDOW;
    }

    function _onlyVerified(address user, uint8 role) internal view {
        address wl = IInvtronDao(dao).whitelistManager();
        if (!IWhitelistManager(wl).isVerified(user, role)) revert Errors.NotVerified();
    }

    /// @dev Storage pointer to an existing request; reverts for ids that were never created.
    function _req(uint256 id) internal view returns (FundingLib.FundingRequest storage) {
        if (id >= _fundingState.nextFundingRequestId) revert Errors.InvalidFundingId();
        return _fundingState.fundingRequests[id];
    }

    function _requireVotingOver(FundingLib.FundingRequest storage req) internal view {
        if (block.timestamp < req.deadline) revert Errors.FundingVotingActive();
    }

    /// @notice Window before the deadline in which a result-flipping ballot, or a late cut, extends voting.
    uint256 public constant ANTI_SNIPE_WINDOW = 1 hours;
    /// @notice A late cut: the raised amount of a passing request falls more than this percentage below
    ///         `lateCutReference`.
    uint256 public constant LATE_CUT_THRESHOLD_PCT = 10;
    /// @notice Maximum total extension per request.
    uint256 public constant MAX_EXTENSION = 24 hours;
    /// @notice Total seconds the request's deadline has been extended by anti-sniping.
    mapping(uint256 => uint256) public extensionUsed;
    /// @notice Highest raised amount, USD(6), seen just before any ballot cast in the current last-hour window (0 if
    ///         there was none). Cleared by every extension, which starts a new window.
    mapping(uint256 => uint256) public lateCutReference;

    // --- Views ---
    function nextFundingRequestId() external view returns (uint256) {
        return _fundingState.nextFundingRequestId;
    }

    function fundingRequests(uint256 id)
        external
        view
        returns (FundingLib.FundingRequest memory)
    {
        return _fundingState.fundingRequests[id];
    }

    function fundingStatus(uint256 id) external view returns (uint8) {
        return uint8(_fundingState.fundingRequests[id].status);
    }

    /// @notice Soft cap of the request in USD(6).
    function fundingAmount(uint256 id) external view returns (uint256) {
        return _fundingState.fundingRequests[id].amount;
    }

    /// @notice For - against, clamped to [0, hardCap], in USD(6). Final once the voting deadline has passed.
    function raisedAmount(uint256 id) external view returns (uint256) {
        return _currentRaisedClamped(_fundingState.fundingRequests[id]);
    }

    /// @notice True if `holder` has a ballot on the request (cast by the holder or by their delegate).
    ///         A wallet that only cast ballots for other holders has none of its own.
    function hasBallot(uint256 id, address holder) public view returns (bool) {
        return priceAtVote[id][holder] != 0; // set on every ballot; the price is never zero
    }

    function proposerOf(uint256 id) external view returns (address) {
        return _fundingState.fundingRequests[id].proposer;
    }

    /// @notice The request's daily conversion limit, in percent of its funded amount: the DAO's dailyLimitPercent when it
    ///         was submitted. A later change of that setting does not touch it. 0 for an id that does not exist.
    function dailyLimitPercentOf(uint256 id) external view returns (uint256) {
        return _fundingState.fundingRequests[id].details.dailyLimitPercent;
    }

    // --- Funding lifecycle ---

    /// @notice Propose a new funding request with caps expressed in USDT(6d).
    /// @dev The fee (the DAO's FUNDING_REQUEST_FEE, $200) is paid in INV from unlocked tokens (reverts
    ///      FeeNeedsUnlockedTokens otherwise) and is non-refundable, whatever the outcome of the request. Half of it
    ///      goes to the treasury, half is burned.
    ///      `details.valuation` is what the startup is worth including the money it raises (post-money), so the DAO's
    ///      share is the amount raised divided by it. That amount ends between the two caps, so both must give a share
    ///      from MIN_DAO_SHARE_BPS to MAX_DAO_SHARE_BPS (DaoShareOutOfRange). With 5% to 10%, the hard cap can be at most
    ///      twice the soft cap. Each request is checked on its own.
    ///      `details.dailyLimitPercent` must be the DAO's dailyLimitPercent of this moment (DailyLimitChanged), so a
    ///      change just before the submission cannot surprise the startup. The request keeps it for good.
    function createFundingRequest(FundingLib.FundingDetails calldata details) external {
        _onlyVerified(msg.sender, IdentityRoles.FOUNDER);
        if (
            details.softCapAmount == 0 ||
            details.hardCapAmount == 0 ||
            details.softCapAmount > details.hardCapAmount
        ) {
            revert Errors.InvalidFundingCaps();
        }
        if (details.softCapAmount < MIN_SOFT_CAP) revert Errors.SoftCapTooLow();
        if (details.valuation == 0) revert Errors.InvalidValuation();
        if (
            details.softCapAmount * 10000 < details.valuation * MIN_DAO_SHARE_BPS
                || details.hardCapAmount * 10000 > details.valuation * MAX_DAO_SHARE_BPS
        ) revert Errors.DaoShareOutOfRange();
        if (details.agreementHash == bytes32(0)) revert Errors.AgreementHashRequired();
        if (details.dailyLimitPercent != IInvtronDao(dao).dailyLimitPercent()) revert Errors.DailyLimitChanged();

        // Collect funding request fee in INV (the DAO uses the allowance, pays the treasury and burns the rest)
        int p = IInvtronDao(dao).getLatestUsdPrice();
        if (p <= 0) revert Errors.OraclePriceInvalid();
        uint256 price = uint256(p);
        if (price < IInvtronDao(dao).MIN_VALID_PRICE()) revert Errors.PriceBelowMinimum();
        uint256 feeInInv = (IInvtronDao(dao).FUNDING_REQUEST_FEE() * 1e18) / price;
        // Caller must approve DAO; manager instructs DAO to collect
        // Use a dedicated fee-collector hook to avoid exposing ERC20 internals; implemented in DAO
        IInvtronDao(dao).collectInvFee(msg.sender, feeInInv);

        FundingLib.createFundingRequest(
            _fundingState,
            msg.sender,
            details,
            VOTING_PERIOD
        );
    }

    /// @notice Endorsers vote on a funding request before it is opened to all users. It opens when the counted votes are
    ///         more than half of the eligible Endorsers and at least ENDORSER_VOTES_FOR_FUNDING_PASS. Only votes of
    ///         Endorsers seated and holding their bar at that moment count; a vote does not return on re-seating.
    function voteOnFundingByEndorser(uint256 id) external {
        FundingLib.FundingRequest storage req = _req(id);
        if (req.proposer == msg.sender) revert Errors.SelfVoting();
        if (req.status != ProposalLib.ProposalStatus.Pending) revert Errors.FundingProposalNotPending();
        if (block.timestamp >= req.deadline) revert Errors.FundingVotingEnded();
        // The GovernanceManager checks the caller's seat, records the vote and counts the seated voters.
        (bool opens, uint256 votes) = governance.endorseFunding(msg.sender, id, ENDORSER_VOTES_FOR_FUNDING_PASS);
        req.endorserVotes = votes;
        if (opens) {
            req.status = ProposalLib.ProposalStatus.Active;
            req.deadline = block.timestamp + VOTING_PERIOD;
            emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Active));
        }
    }

    /// @notice Whether `endorser` has a vote on request `id` from its present seat (false once it leaves it).
    function fundingEndorsersVoted(uint256 id, address endorser) external view returns (bool) {
        return governance.fundingEndorsersVoted(id, endorser);
    }

    /// @notice Expire a pending funding request if deadline passed without enough endorser votes.
    function expireFundingRequest(uint256 id) external {
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Pending) revert Errors.FundingProposalNotPending();
        if (block.timestamp < req.deadline) revert Errors.FundingVotingActive();
        req.status = ProposalLib.ProposalStatus.Defeated;
        emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Defeated));
    }

    /// @notice Vote on an active funding request. The ballot is public and counted at once.
    /// @param id Funding request.
    /// @param inFavor true for, false against.
    /// @param tokenHolder Holder whose power is used: msg.sender, or a holder who delegated to msg.sender.
    ///        A ballot cast for a holder carries the holder's power, plus the caster's own power only
    ///        the first time the caster's power is used on this request.
    ///      Every reward the ballot earns is scaled by `rewardShareAtVote`: the earlier it is cast, the more.
    ///      A ballot in the last ANTI_SNIPE_WINDOW extends the deadline by that window, once, if it flips the
    ///      pass/fail result, or if the request was passing and it lowers the raised amount to more than
    ///      LATE_CUT_THRESHOLD_PCT percent below `lateCutReference`. At most MAX_EXTENSION in total per request.
    function voteOnFundingByUser(uint256 id, bool inFavor, address tokenHolder) external {
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Active) revert Errors.FundingProposalNotActiveUser();
        if (block.timestamp >= req.deadline) revert Errors.FundingVotingEnded();

        // The proposer may not cast any ballot on their own request, not even as a proxy.
        if (msg.sender == req.proposer) revert Errors.SelfVoting();

        // Prepare delegated vote and lock timing inside DAO
        address voter = IInvtronDao(dao).prepareFundingVote(msg.sender, tokenHolder);
        if (voter == address(0)) revert Errors.InvalidTokenHolder();

        if (voter == req.proposer) revert Errors.SelfVoting();

        if (fundingUsersVoted[id][voter]) revert Errors.FundingUserAlreadyVoted();

        // --- Price validation & normalization ---
        int p = IInvtronDao(dao).getLatestUsdPrice();
        if (p <= 0) revert Errors.OraclePriceInvalid();
        uint256 price = uint256(p);
        // Each leg counts exactly the tokens that get locked: the whole current balance (H-6). A
        // balance already locked by a ballot on another open request counts again: it is the same
        // lock, which only extends (M-17).
        // The caster's own power counts once per request: only if it has not already been used
        // (own ballot, an earlier ballot cast for a holder, or a ballot someone cast for them).
        uint256 senderTokens = fundingUsersVoted[id][msg.sender]
            ? 0
            : IERC20(dao).balanceOf(msg.sender);
        uint256 voterTokens = voter != msg.sender ? IERC20(dao).balanceOf(voter) : 0;
        uint256 senderPower = senderTokens == 0 ? 0 : _getVotingValueByVotes(msg.sender, senderTokens, int(price), req.amount);
        uint256 delegatedPower = voterTokens == 0 ? 0 : _getVotingValueByVotes(voter, voterTokens, int(price), req.amount);
        uint256 power = senderPower + delegatedPower;
        if (power == 0) revert Errors.NoVotingPower();
        bool passedBefore = _passed(req, id); // anti-sniping (M-4): result if voting closed now
        uint256 raisedBefore = _currentRaisedClamped(req);
        // No hard-cap clamp here: every ballot records its full power, so the order of votes does
        // not change the result. _currentRaisedClamped clamps the total instead.

        // --- Effects: all state writes before any external interactions ---

        // Mark both the token holder AND the caster as having voted so neither
        // can cast a second independent ballot on this proposal.
        // Only the holder's direction is recorded: the caster's own ballot, if any, keeps its own.
        fundingUsersVoted[id][voter] = true;
        fundingUserVoteChoice[id][voter] = inFavor;
        if (voter != msg.sender) {
            fundingUsersVoted[id][msg.sender] = true;
        }

        if (inFavor) {
            req.userVotesFor += power;
        } else {
            req.userVotesAgainst += power;
        }
        // An address counts as a voter only if the holding behind its own leg is worth the minimum.
        if (voter == msg.sender) {
            _countFor(id, voter, senderTokens, senderPower, price, inFavor);
        } else {
            _countFor(id, voter, voterTokens, delegatedPower, price, inFavor);
            _countFor(id, msg.sender, senderTokens, senderPower, price, inFavor);
        }

        if (voter == msg.sender) {
            votingPowerAtVote[id][voter] = senderPower;
        } else {
            votingPowerAtVote[id][voter] = delegatedPower;
            delegateePowerAtVote[id][voter] = senderPower;
            if (senderPower > 0) ownPowerHolder[id][msg.sender] = voter;
            // Only a delegate who actually cast the ballot shares in the reward.
            delegateAtVote[id][voter] = msg.sender;
        }
        // Snapshot the oracle price at vote time for reward calculations (also marks the ballot: see hasBallot)
        priceAtVote[id][voter] = price;
        rewardShareAtVote[id][voter] = _currentRewardShare(id, req);

        _extendIfSniped(id, req, passedBefore, raisedBefore);

        // --- Interactions: external calls last ---
        // The lock must outlast the request: the deadline can still grow by the unused extension allowance.
        uint256 lastClose = req.deadline + MAX_EXTENSION - extensionUsed[id];
        if (senderPower > 0) {
            IInvtronDao(dao).lockTokensForFunding(msg.sender, lastClose);
        }
        if (voter != msg.sender && delegatedPower > 0) {
            IInvtronDao(dao).lockTokensForFunding(voter, lastClose);
        }

        emit EventLib.Voted(id, voter, inFavor, power);
    }

    /// @notice Close a request once the voting deadline has passed. One that did not pass is Defeated.
    ///         A passed one the E-CEO did not release within RELEASE_WINDOW is Vetoed; anyone may close it. The window
    ///         does not run while the E-CEO seat is empty or a successor is Elected, and nothing lapses in that time.
    function finalizeFundingRequest(uint256 id) external {
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Active) revert Errors.FundingProposalNotActive();
        _requireVotingOver(req);
        ProposalLib.ProposalStatus st = ProposalLib.ProposalStatus.Defeated;
        if (_passed(req, id)) {
            if (req.ceoApproved || !_releaseLapsed(req.deadline)) {
                revert Errors.FundingProposalPassed();
            }
            st = ProposalLib.ProposalStatus.Vetoed;
        }
        req.status = st;
        emit EventLib.ProposalStatusUpdated(id, uint8(st));
    }

    /// @notice The E-CEO rejects a passed, unreleased request. It becomes Vetoed and is marked `fundingRejected`:
    ///         no ballot on it is paid. (A request Vetoed because the release window lapsed pays its in-favour voters.)
    ///         Only within the same RELEASE_WINDOW as a release (ReleaseWindowClosed after it).
    ///         Not during a handover (CeoHandoverFreeze): the successor decides once activated.
    /// @param reason Short reason code (bytes32) published in the event.
    function rejectFundingRequest(uint256 id, bytes32 reason) external {
        _onlyCeoNoHandover();
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Active) revert Errors.FundingProposalNotActive();
        _requireVotingOver(req);
        if (!_passed(req, id)) revert Errors.FundingProposalFailed();
        if (req.ceoApproved) revert Errors.FundingRequestAlreadyApproved();
        if (_releaseLapsed(req.deadline)) revert Errors.ReleaseWindowClosed();
        req.status = ProposalLib.ProposalStatus.Vetoed;
        fundingRejected[id] = true;
        emit EventLib.FundingRequestRejected(id, reason);
        emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Vetoed));
    }

    /// @notice CEO approval required before a passed funding request can mint tokens. Within RELEASE_WINDOW of the
    ///         voting deadline, not counting the time in which no E-CEO could act. Not during a handover
    ///         (CeoHandoverFreeze).
    function releaseFundingRequest(uint256 id) external {
        _onlyCeoNoHandover();
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Active) revert Errors.FundingProposalNotActive();
        _requireVotingOver(req);
        if (!_passed(req, id)) revert Errors.FundingProposalFailed();
        if (req.ceoApproved) revert Errors.FundingRequestAlreadyApproved();
        if (_releaseLapsed(req.deadline)) revert Errors.ReleaseWindowClosed();
        req.ceoApproved = true;
        emit EventLib.FundingRequestApproved(id);
    }

    /// @notice Execute a passed funding request: mint the raised amount of INV-USD and seed exchange state.
    function mintTokensForFundingRequest(uint256 id) external {
        FundingLib.FundingRequest storage req = _req(id);
        if (req.status != ProposalLib.ProposalStatus.Active) revert Errors.FundingProposalNotActiveExecution();
        _requireVotingOver(req);
        if (!_passed(req, id)) revert Errors.FundingProposalFailed();
        if (!req.ceoApproved) revert Errors.FundingRequestNotApproved();

        // Mark executed
        req.status = ProposalLib.ProposalStatus.Executed;
        uint256 mintAmount = _currentRaisedClamped(req) * 1e12; // convert USD(6) to token(18)

        // Mint INV-USD via DAO (owner of token) and seed exchange remaining
        IInvtronDao(dao).mintInvUsdByManager(req.proposer, mintAmount);
        IInvtronDao(dao).seedExchangeRemaining(id, mintAmount, req.details.dailyLimitPercent);

        emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Executed));
    }

    // --- Rewards ---
    /// @notice View expected reward for a voter after finalization.
    function getVotingReward(uint256 fundingRequestId, address voter)
        external
        view
        returns (uint256 rewardInvWei)
    {
        FundingLib.FundingRequest storage req = _fundingState.fundingRequests[fundingRequestId];
        if (!_finalized(req.status)) {
            return 0;
        }
        // No ballot, no reward. Without this check the default `false` choice of a wallet that
        // only cast ballots for other holders would read as an "against" vote.
        if (!hasBallot(fundingRequestId, voter)) return 0;
        bool votedFor = fundingUserVoteChoice[fundingRequestId][voter];
        bool correct = _isCorrect(fundingRequestId, req.status, votedFor);
        if (!correct) return 0;

        (address delegatee, uint256 baseInv) = _payoutParts(fundingRequestId, voter);
        rewardInvWei = delegatee != address(0) ? (baseInv * 90) / 100 : baseInv;
    }

    /// @notice Reward a delegate can claim with `claimDelegateReward` for the own power it used when
    ///         casting a ballot for a holder. Its 10% share of the holder's power is paid in the holder's claim.
    function getDelegateReward(uint256 fundingRequestId, address delegate) public view returns (uint256) {
        address holder = ownPowerHolder[fundingRequestId][delegate];
        if (holder == address(0) || delegateRewardClaimed[fundingRequestId][delegate]) return 0;
        FundingLib.FundingRequest storage req = _fundingState.fundingRequests[fundingRequestId];
        bool votedFor = fundingUserVoteChoice[fundingRequestId][holder];
        bool correct = _isCorrect(fundingRequestId, req.status, votedFor);
        if (!correct) return 0;
        return _legReward(fundingRequestId, req, holder, delegateePowerAtVote[fundingRequestId][holder]);
    }

    /// @notice Claim the reward for your own power used when you cast a ballot for a holder. Independent of
    ///         whether the holder claims.
    function claimDelegateReward(uint256 fundingRequestId) external {
        if (delegateRewardClaimed[fundingRequestId][msg.sender]) revert Errors.RewardAlreadyClaimed();
        FundingLib.FundingRequest storage req = _req(fundingRequestId);
        if (!_finalized(req.status)) {
            revert Errors.ProposalNotFinalized();
        }
        address holder = ownPowerHolder[fundingRequestId][msg.sender];
        if (holder == address(0)) revert Errors.AddressDidNotVote();
        uint256 reward = getDelegateReward(fundingRequestId, msg.sender);
        if (reward == 0) revert Errors.VoteMismatch();
        delegateRewardClaimed[fundingRequestId][msg.sender] = true;
        IInvtronDao(dao).mintGovByManager(msg.sender, reward);
        emit EventLib.RewardClaimed(msg.sender, reward);
    }

    /// @notice Claim voting rewards for a funding proposal.
    function claimReward(uint256 fundingRequestId) external {
        if (rewardClaimed[fundingRequestId][msg.sender]) revert Errors.RewardAlreadyClaimed();
        FundingLib.FundingRequest storage req = _req(fundingRequestId);
        if (!_finalized(req.status)) {
            revert Errors.ProposalNotFinalized();
        }
        // No ballot, no reward (a default `false` choice must not read as "against").
        if (!hasBallot(fundingRequestId, msg.sender)) revert Errors.AddressDidNotVote();
        bool votedFor = fundingUserVoteChoice[fundingRequestId][msg.sender];
        bool correct = _isCorrect(fundingRequestId, req.status, votedFor);
        if (!correct) revert Errors.VoteMismatch();

        (address delegatee, uint256 baseInv) = _payoutParts(fundingRequestId, msg.sender);
        rewardClaimed[fundingRequestId][msg.sender] = true;
        if (delegatee != address(0)) {
            uint256 delegatorShare = (baseInv * 90) / 100;
            uint256 delegateeShare = baseInv - delegatorShare;
            IInvtronDao(dao).mintGovByManager(msg.sender, delegatorShare);
            IInvtronDao(dao).mintGovByManager(delegatee, delegateeShare);
            emit EventLib.RewardClaimed(msg.sender, delegatorShare);
        } else {
            IInvtronDao(dao).mintGovByManager(msg.sender, baseInv);
            emit EventLib.RewardClaimed(msg.sender, baseInv);
        }
    }

    // --- Internals ---
    /// @dev Anti-sniping: a ballot in the last ANTI_SNIPE_WINDOW that flips the pass/fail result, or completes a late
    ///      cut, extends the deadline by that window, up to MAX_EXTENSION in total per request. The cut is measured
    ///      over all ballots of the window, as one ballot leg is too small to make it alone.
    function _extendIfSniped(
        uint256 id,
        FundingLib.FundingRequest storage req,
        bool passedBefore,
        uint256 raisedBefore
    ) internal {
        if (block.timestamp + ANTI_SNIPE_WINDOW < req.deadline) return;
        uint256 peak = lateCutReference[id];
        if (raisedBefore > peak) {
            peak = raisedBefore;
            lateCutReference[id] = peak;
        }
        uint256 raised = _currentRaisedClamped(req);
        bool lateCut = passedBefore && raised < raisedBefore
            && raised * 100 < peak * (100 - LATE_CUT_THRESHOLD_PCT);
        if (!lateCut && _passed(req, id) == passedBefore) return;
        uint256 used = extensionUsed[id];
        if (used >= MAX_EXTENSION) return;
        uint256 add = MAX_EXTENSION - used < ANTI_SNIPE_WINDOW ? MAX_EXTENSION - used : ANTI_SNIPE_WINDOW;
        extensionUsed[id] = used + add;
        req.deadline += add;
        delete lateCutReference[id];
        emit EventLib.FundingDeadlineExtended(id, req.deadline);
    }

    function _finalized(ProposalLib.ProposalStatus st) internal pure returns (bool) {
        return st == ProposalLib.ProposalStatus.Executed || st == ProposalLib.ProposalStatus.Defeated
            || st == ProposalLib.ProposalStatus.Vetoed;
    }

    /// @dev A ballot matched the community result: in favour on Executed, or on Vetoed unless the E-CEO rejected the
    ///      request; against on Defeated.
    ///      On Defeated, against-voters are paid only if at least minForVoters distinct addresses voted and the
    ///      in-favour ballots alone, before against-votes are subtracted, reached the soft cap. A request that
    ///      could never pass pays nobody.
    function _isCorrect(uint256 id, ProposalLib.ProposalStatus st, bool votedFor) internal view returns (bool) {
        if (votedFor) {
            return st == ProposalLib.ProposalStatus.Executed
                || (st == ProposalLib.ProposalStatus.Vetoed && !fundingRejected[id]);
        }
        FundingLib.FundingRequest storage req = _fundingState.fundingRequests[id];
        return st == ProposalLib.ProposalStatus.Defeated && totalVoterCount[id] >= minForVoters
            && req.userVotesFor >= req.details.softCapAmount;
    }

    /// @dev An address counts (once per request) only if the INV counted for its own leg is worth the minimum
    ///      holding at the ballot's price. It adds to the total voter count, and to the in-favour count if the
    ///      ballot is in favour. A leg with no power locks nothing, so it never counts.
    function _countFor(uint256 id, address who, uint256 ownTokens, uint256 ownPower, uint256 price, bool inFavor)
        internal
    {
        if (ownPower != 0 && (ownTokens * price) / 1e30 >= MIN_COUNTED_HOLDING_USD && !_countedFor[id][who]) {
            _countedFor[id][who] = true;
            totalVoterCount[id] += 1;
            if (inFavor) forVoterCount[id] += 1;
        }
    }

    /// @dev PoDD cap (M-3). Total PoDD on a request is at most the PoDD share of the raised amount
    ///      (Executed, or Vetoed by a lapsed release window) or of the soft cap (Defeated), shared pro rata over the correct side's
    ///      recorded power (the sum of all its legs). Rounds down.
    function _capped(FundingLib.FundingRequest storage req, uint256 inv) internal view returns (uint256) {
        bool defeated = req.status == ProposalLib.ProposalStatus.Defeated;
        uint256 total = defeated ? req.userVotesAgainst : req.userVotesFor;
        uint256 cap = defeated ? req.details.softCapAmount : _currentRaisedClamped(req);
        return total > cap ? (inv * cap) / total : inv;
    }

    /// @dev Pass rule. Final once the voting deadline has passed (no more votes can change it).
    function _passed(FundingLib.FundingRequest storage req, uint256 id) internal view returns (bool) {
        return req.userVotesFor > req.userVotesAgainst
            && _currentRaisedClamped(req) >= req.details.softCapAmount
            && forVoterCount[id] >= minForVoters;
    }

    /// @dev Convert a USD(6) voting value into INV(18) at the PoDD share.
    ///      tokensWei = usd6 * share% * 1e30 / price(18)  ==  usd6 * share * 1e28 / price
    function _toInv(uint256 usd6, uint256 price) internal view returns (uint256) {
        return (usd6 * PODD_SHARE_PCT * 1e28) / price;
    }

    function _getVotingValueByVotes(address who, uint256 tokens, int price, uint256 requestAmount)
        internal
        view
        returns (uint256 value)
    {
        // --- Constants for the model (using basis points for precision) ---

        // 1. Get user's INV balance and its USD value
        uint256 invValueUsd = (tokens * uint256(price)) / 1e30; // USD(6)

        // 2. Get the user's holding duration from the DAO
        uint256 age = IInvtronDao(dao).balanceAge(who);
        uint256 holdingDuration = block.timestamp > age ? block.timestamp - age : 0;

        // 3. Calculate the effective rate in basis points
        uint256 effectiveRateBps;
        if (holdingDuration >= MATURATION_PERIOD) {
            effectiveRateBps = MAX_RATE_BPS;
        } else {
            uint256 rateIncreaseBps = MAX_RATE_BPS - BASE_RATE_BPS;
            uint256 bonusBps = (rateIncreaseBps * holdingDuration) / MATURATION_PERIOD;
            effectiveRateBps = BASE_RATE_BPS + bonusBps;
        }

        // 4. Calculate the time-weighted voting value
        value = (invValueUsd * effectiveRateBps) / 10000;

        // 5. Apply the existing 10% cap relative to the request amount (soft cap)
        uint256 maxValue = requestAmount / 10;
        if (value > maxValue) {
            value = maxValue;
        }
    }

    function _currentRaisedClamped(FundingLib.FundingRequest storage req)
        internal
        view
        returns (uint256 raised)
    {
        if (req.userVotesFor > req.userVotesAgainst) {
            raised = req.userVotesFor - req.userVotesAgainst;
        }
        uint256 cap = req.details.hardCapAmount;
        if (raised > cap) raised = cap;
    }

    function _payoutParts(uint256 fundingRequestId, address voter)
        internal
        view
        returns (address delegatee, uint256 baseInv)
    {
        FundingLib.FundingRequest storage req = _fundingState.fundingRequests[fundingRequestId];
        bool votedFor = fundingUserVoteChoice[fundingRequestId][voter];
        bool correct = _isCorrect(fundingRequestId, req.status, votedFor);
        if (!correct) return (address(0), 0);
        // Use the price snapshotted at vote time, not the current live price
        if (!hasBallot(fundingRequestId, voter)) return (address(0), 0);
        delegatee = delegateAtVote[fundingRequestId][voter];
        baseInv = _legReward(fundingRequestId, req, voter, votingPowerAtVote[fundingRequestId][voter]);
    }

    /// @dev Reward of one leg of `holder`'s ballot: capped pro rata first, then scaled by the ballot's early-vote
    ///      share, so the total on a request stays within the cap. Uses the ballot's price.
    function _legReward(uint256 id, FundingLib.FundingRequest storage req, address holder, uint256 usd6)
        internal
        view
        returns (uint256)
    {
        return (_capped(req, _toInv(usd6, priceAtVote[id][holder])) * rewardShareAtVote[id][holder]) / 100;
    }

    /// @dev Share for a ballot cast now. The holder vote opened VOTING_PERIOD before the unextended deadline:
    ///      every extension adds the same seconds to `deadline` and to `extensionUsed`.
    function _currentRewardShare(uint256 id, FundingLib.FundingRequest storage req) internal view returns (uint256) {
        uint256 elapsed = block.timestamp + VOTING_PERIOD + extensionUsed[id] - req.deadline;
        if (elapsed < REWARD_STAGE) return FIRST_STAGE_SHARE_PCT;
        if (elapsed < 2 * REWARD_STAGE) return SECOND_STAGE_SHARE_PCT;
        return LATE_SHARE_PCT;
    }
}
