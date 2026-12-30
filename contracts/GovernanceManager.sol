//GovernanceManager.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./CeoManager.sol";
import "./interfaces/IInvtronDao.sol";
import "./interfaces/IWhitelistManager.sol";
import "./libraries/Errors.sol";
import "./libraries/EventLib.sol";
import "./libraries/EndorserLib.sol";
import "./libraries/ProposalLib.sol";

/**
 * @title GovernanceManager
 * @notice E-CEO elections and removal, the Endorser board and the Endorser votes of INVTRON_DAO.
 * @dev The source of truth for the E-CEO seat and for who is an Endorser. The token (balances, vote locks, proxy
 *      mapping, Endorser support, price feed) stays in the DAO; token-level actions go through DAO hooks that
 *      only this contract may call. Deploy this first, then the DAO with this address, then call setDao.
 */
contract GovernanceManager is CeoManager {
    // --- Constants for Fees & Thresholds ---
    uint256 public constant CEO_APPLICATION_FEE = 100 * 1e18; // $100
    uint256 public constant ENDORSER_APPLICATION_FEE = 200 * 1e18; // $200
    uint256 public constant CEO_REQUIRED_BALANCE_USD = 25000 * 1e18; // $25,000
    uint256 public constant ENDORSER_REQUIRED_BALANCE_USD = 10000 * 1e18; // $10,000
    uint256 public constant VOTING_PERIOD = 72 hours;
    /// @notice Window before an election's deadline in which a result-flipping ballot extends voting.
    uint256 public constant ANTI_SNIPE_WINDOW = 1 hours;
    /// @notice Most an election's deadline can be extended in total by anti-sniping.
    uint256 public constant MAX_EXTENSION = 24 hours;
    uint256 public constant MAX_ACTIVE_ENDORSERS = 50;
    /// @notice Most candidates that can be seated in any NEW_ENDORSER_WINDOW, on empty seats and in place of members
    ///         together, so that nobody can take over the board before the Endorsers can react. The initial Endorsers do
    ///         not count.
    uint256 public constant MAX_NEW_ENDORSERS = 3;
    uint256 public constant NEW_ENDORSER_WINDOW = 7 days;
    /// @notice No candidate is seated in this time after the Endorsers removed an E-CEO, so that people it had approved
    ///         cannot keep joining before a successor can end their approvals. The pause goes on when a successor takes
    ///         office. It does not apply while fewer than ENDORSER_VOTES_FOR_CEO_PASS Endorsers are eligible (they could
    ///         not open the election of a successor) or while the price feed cannot be read (they may need new members
    ///         to replace it, and seats can then be taken for only SEAT_PRICE_MAX_AGE).
    uint256 public constant REMOVAL_SEAT_PAUSE = 30 days;
    /// @notice Oldest last accepted price a seat can be taken at while the feed is dead.
    uint256 public constant SEAT_PRICE_MAX_AGE = 7 days;

    /// @notice Floor of the Endorser votes that open a CEO application for voting (14 on mainnet). Opening also needs
    ///         more than half of the eligible Endorsers. Set at deployment.
    uint256 public immutable ENDORSER_VOTES_FOR_CEO_PASS;
    /// @notice Support a candidate needs to take an Endorser seat, in USD (18 decimals).
    uint256 public immutable MIN_SEAT_SUPPORT_USD;
    /// @notice Least distinct voters a CEO election needs to elect.
    uint256 public immutable MIN_CEO_VOTERS;
    /// @notice Least counted removal votes that remove the E-CEO (a minimum: removal also needs more than half of the
    ///         eligible Endorsers). Set at deployment.
    uint256 public immutable ceoRemovalVotes;
    /// @notice Least value of a ballot, in USD (18 decimals), for its holder to count toward MIN_CEO_VOTERS.
    uint256 public immutable MIN_CEO_VOTE_VALUE_USD;

    // --- Wiring ---
    /// @notice Address that deployed this contract; the only one allowed to call setDao.
    address public immutable deployer;
    IInvtronDao public dao;
    IWhitelistManager public whitelistManager;
    /// @dev The DAO's FundingManagerContract, read at setDao: the only caller of `endorseFunding`.
    address private _fundingManager;
    /// @dev The DAO's BuybackManager, read at setDao: the only caller of `endorseBuyback`.
    address private _buybackManager;

    event DaoSet(address indexed dao);

    struct CeoApplication {
        address applicant;
        uint256 endorserVotes; // counted votes at the last Endorser vote
        uint256 userVotesFor;
        uint256 userVotesAgainst;
        uint256 deadline;
        ProposalLib.ProposalStatus status;
    }

    // --- Release window pause ---
    /// @dev The closed periods in which no E-CEO could act, oldest first and not overlapping, and the start of the
    ///      one running now (0: an E-CEO can act). Written only by `_syncReleasePause`.
    struct PausedPeriod {
        uint64 start;
        uint64 end;
    }
    PausedPeriod[] private _pausedPeriods;
    uint256 private _pausedSince;

    // --- Elections ---
    // Ids start at 1 so activeCeoApplication == 0 means "none"
    uint256 public nextCeoApplicationId = 1;
    mapping(uint256 => CeoApplication) public ceoApplications;
    mapping(uint256 => mapping(address => bool)) public ceoUsersVoted;
    /// @notice Distinct holders whose ballot (for or against) on a CEO application was worth at least
    ///         MIN_CEO_VOTE_VALUE_USD when cast. Only these count toward MIN_CEO_VOTERS.
    mapping(uint256 => uint256) public ceoVoterCount;
    /// @notice Total seconds an application's holder vote has been extended by anti-sniping.
    mapping(uint256 => uint256) public ceoExtensionUsed;
    /// @notice Counts elected E-CEOs; an application from an older epoch can no longer win.
    uint256 public electionEpoch;
    /// @notice Election epoch in which a CEO application was created.
    mapping(uint256 => uint256) public ceoApplicationEpoch;
    // Track active applications per address to prevent duplicates
    mapping(address => uint256) public activeCeoApplication;
    /// @notice Expiry of the applicant's E-CEO verification as recorded at application (O-1). Activation checks this
    ///         instead of the live record, so nobody can revoke or overwrite the candidate's identity mid-election.
    mapping(address => uint256) public ceoVerifiedUntil;
    /// @notice INV a candidate must keep while its candidacy lasts: CEO_REQUIRED_BALANCE_USD converted once, at the
    ///         application price. 0 when the wallet is not a candidate (an E-CEO in office is not locked).
    mapping(address => uint256) public ceoHoldingInv;

    // --- One election at a time ---
    /// @notice The CEO application in its holder vote (status Active) until it is finalised; 0 when there is none.
    uint256 public activeCeoElection;
    /// @dev The clock of the Endorser stage stands still while an election runs: when the running election opened,
    ///      the total duration of the finished ones, and that total as each application saw it when it was created.
    uint256 private _electionOpenedAt;
    uint256 private _pastElectionTime;
    mapping(uint256 => uint256) private _electionTimeAtApplication;

    // --- Endorser board ---
    mapping(address => EndorserLib.EndorserCandidate) public endorserCandidates;
    address[] private _activeEndorserList;
    /// @notice INV an Endorser must hold to keep its seat: ENDORSER_REQUIRED_BALANCE_USD converted once, at the
    ///         price when the seat was taken (deployment for initial Endorsers). 0 when not seated.
    mapping(address => uint256) public endorserBarInv;
    /// @dev Ring of the last MAX_NEW_ENDORSERS seating times; the slot to write next holds the oldest.
    uint256[MAX_NEW_ENDORSERS] private _seatedAt;
    uint256 private _seatingSlot;
    /// @dev When the Endorsers last removed an E-CEO; 0 when they never did.
    uint256 private _ceoRemovedAt;

    // --- Endorser votes ("motions", design rule 3) ---
    /// @dev The decisions the Endorsers vote on.
    enum Motion { CeoRemoval, FeedCancel, CeoApplication, Funding, ElectedCeoVoid, VerifierAppoint, VerifierDismiss, RevocationCancel, FeedProposal, ExchangeBrake, Buyback }
    /// @dev Motion id => Endorser => the seat it voted from (`_seatsLeft + 1` then; 0: no vote). The vote is current
    ///      only while the Endorser has not left a seat since.
    mapping(bytes32 => mapping(address => uint256)) private _motionVotes;
    /// @dev Seats an address has left. Makes every vote it cast from an earlier seat void for good.
    mapping(address => uint256) private _seatsLeft;
    /// @dev Vacancy motions carried out per verifier: voids the votes cast on it (either way) before the last one.
    mapping(address => uint256) private _verifierRound;
    /// @dev Request id => `ceoTerm + 1` of the E-CEO whose brake change (or lifting) is open; 0: none.
    mapping(uint256 => uint256) private _brakeOpenedTerm;
    /// @dev Brake changes carried out per request: voids the votes cast for the earlier ones.
    mapping(uint256 => uint256) private _brakeRound;

    /// @notice Deployment settings; fixed for the life of the contract.
    /// @param endorserVotesForCeoPass Floor of the Endorser votes that open a CEO application for voting (also needs a
    ///        majority of eligible Endorsers).
    /// @param minSeatSupportUsd Least endorserSupport, valued in USD (18 decimals) like the Endorser bar, a candidate needs to take a seat; must be above 0.
    /// @param minCeoVoters Least distinct voters (for or against) a CEO election needs to elect; must be above 0.
    /// @param ceoRemovalVotes Least eligible-Endorser votes that remove the E-CEO (also needs a majority of eligible Endorsers); 1 to MAX_ACTIVE_ENDORSERS.
    /// @param minCeoVoteValueUsd Least ballot value in USD (18 decimals) for a holder to count toward minCeoVoters; must be above 0.
    struct GovernanceConfig {
        uint256 endorserVotesForCeoPass;
        uint256 minSeatSupportUsd;
        uint256 minCeoVoters;
        uint256 ceoRemovalVotes;
        uint256 minCeoVoteValueUsd;
    }

    /// @notice Seat the initial E-CEO and Endorsers. Their INV bars are fixed in setDao.
    constructor(address _initialCeo, address[] memory _initialEndorsers, GovernanceConfig memory cfg) {
        if (cfg.endorserVotesForCeoPass == 0 || cfg.endorserVotesForCeoPass > MAX_ACTIVE_ENDORSERS || cfg.minSeatSupportUsd == 0 || cfg.minCeoVoters == 0 || cfg.ceoRemovalVotes == 0 || cfg.ceoRemovalVotes > MAX_ACTIVE_ENDORSERS || cfg.minCeoVoteValueUsd == 0) revert Errors.InvalidSettings();
        if (_initialCeo == address(0)) revert Errors.ZeroAddress();
        ENDORSER_VOTES_FOR_CEO_PASS = cfg.endorserVotesForCeoPass;
        MIN_SEAT_SUPPORT_USD = cfg.minSeatSupportUsd;
        MIN_CEO_VOTERS = cfg.minCeoVoters;
        ceoRemovalVotes = cfg.ceoRemovalVotes;
        MIN_CEO_VOTE_VALUE_USD = cfg.minCeoVoteValueUsd;
        deployer = msg.sender;

        _setCeo(_initialCeo);
        if (_initialEndorsers.length > MAX_ACTIVE_ENDORSERS) {
            revert Errors.TooManyInitialEndorsers();
        }
        for (uint256 i = 0; i < _initialEndorsers.length; i++) {
            address e = _initialEndorsers[i];
            if (e == address(0)) revert Errors.ZeroAddress();
            if (endorserCandidates[e].active) revert Errors.DuplicateEndorser();
            endorserCandidates[e].registered = true;
            endorserCandidates[e].active = true;
            _activeEndorserList.push(e);
        }
    }

    /// @notice One-time wiring of the DAO, which must name this contract as its governance. Deployer only.
    /// @dev Fixes each initial Endorser's INV bar at the price the DAO recorded at its deployment and locks it: an
    ///      initial Endorser can send no INV out until it holds more than the bar. A voting proxy it signed before this
    ///      call is deleted. Emits InitialEndorserSeated for each of them.
    function setDao(address _dao) external {
        if (msg.sender != deployer) revert Errors.OnlyDeployer();
        if (address(dao) != address(0)) revert Errors.DaoAlreadySet();
        if (_dao == address(0)) revert Errors.DaoAddressZero();
        dao = IInvtronDao(_dao);
        if (IInvtronDao(_dao).governance() != address(this)) revert Errors.GovernanceMismatch();
        whitelistManager = IWhitelistManager(IInvtronDao(_dao).whitelistManager());
        _fundingManager = IInvtronDao(_dao).fundingManager();
        _buybackManager = IInvtronDao(_dao).buybackWallet();
        uint256 initialBar = _barAt(ENDORSER_REQUIRED_BALANCE_USD, IInvtronDao(_dao).lastPrice());
        for (uint256 i = 0; i < _activeEndorserList.length; i++) {
            _seat(_activeEndorserList[i], initialBar);
            emit EventLib.InitialEndorserSeated(_activeEndorserList[i], initialBar);
        }
        emit DaoSet(_dao);
    }

    // --- Views ---

    /// @notice True when `account` holds a seat, whether or not it still holds its bar.
    function isEndorser(address account) public view returns (bool) {
        return endorserBarInv[account] != 0;
    }

    /// @notice True when `account` holds a seat and still holds its INV bar (`endorserBarInv`, fixed at seating).
    /// @dev Verification is checked only when a seat is taken (`challengeEndorser`). CEO, funding, feed cancel and
    ///      E-CEO removal votes need only the seat and the holding, so the E-CEO cannot silence Endorsers by
    ///      revoking records or removing verifiers. The stored bar is non-zero exactly while the account is seated.
    function isEligibleEndorser(address account) public view returns (bool) {
        uint256 bar = endorserBarInv[account];
        return bar != 0 && dao.balanceOf(account) >= bar;
    }

    /// @notice Seated Endorsers that still hold their INV bar: the denominator of the Endorser majorities.
    function eligibleEndorserCount() external view returns (uint256 eligible) {
        (eligible, ) = _tally(bytes32(0));
    }

    /// @notice The active Endorser list.
    function activeEndorserList() external view returns (address[] memory) {
        return _activeEndorserList;
    }

    /// @notice The roles of `account` that bar delegating to others: E-CEO candidate, elected or sitting E-CEO
    ///         (`ceoRole`) and seated Endorser (`seated`). The DAO asks this.
    function rolesOf(address account) external view returns (bool ceoRole, bool seated) {
        return (ceoStatus[account] != CeoStatus.None, isEndorser(account));
    }

    /// @notice The time since `since` in which no E-CEO could act (the seat empty, or a successor Elected and not yet
    ///         activated or voided), and whether that is so now. The FundingManagerContract does not count this time
    ///         toward a request's release window.
    /// @param since Start of the span, normally a request's final voting deadline.
    /// @return paused Seconds of the span from `since` to now that were paused.
    /// @return pausedNow True while no E-CEO can act.
    function releasePause(uint256 since) external view returns (uint256 paused, bool pausedNow) {
        uint256 start = _pausedSince;
        pausedNow = start != 0;
        if (pausedNow && block.timestamp > since) paused = block.timestamp - (start > since ? start : since);
        // Newest first, so only the periods that ended after `since` are read.
        for (uint256 i = _pausedPeriods.length; i > 0; i--) {
            PausedPeriod storage p = _pausedPeriods[i - 1];
            if (p.end <= since) break;
            paused += p.end - (p.start > since ? p.start : since);
        }
    }

    // --- Internal helpers ---

    /// @dev Opens or closes the paused period to match the seat. Call after every change of `currentCeo` or
    ///      `electedCeo`.
    function _syncReleasePause() private {
        bool paused = currentCeo == address(0) || electedCeo != address(0);
        uint256 start = _pausedSince;
        if (paused) {
            if (start == 0) _pausedSince = block.timestamp;
        } else if (start != 0) {
            _pausedPeriods.push(PausedPeriod(uint64(start), uint64(block.timestamp)));
            _pausedSince = 0;
        }
    }

    /// @dev Sets the DAO's governance lock of `account` to the largest amount any reason holds it to: the seat bar
    ///      (`endorserBarInv`) or the candidate holding (`ceoHoldingInv`). A new reason is added here.
    function _syncGovernanceLock(address account) internal {
        uint256 bar = endorserBarInv[account];
        uint256 holding = ceoHoldingInv[account];
        dao.setGovernanceLock(account, bar > holding ? bar : holding);
    }

    /// @dev INV worth `usd` (18 decimals) at price `p` (rounded up); unreachable when `p` is not positive.
    function _barAt(uint256 usd, int p) internal pure returns (uint256) {
        if (p <= 0) return type(uint256).max;
        return (usd * 1e18 + uint256(p) - 1) / uint256(p);
    }

    /// @dev The price of a seat (bar and support minimum, fixed for good): as `_priceOrLast`, but a fallback price must
    ///      be at most SEAT_PRICE_MAX_AGE old.
    function _seatPrice() private view returns (int) {
        try dao.getLatestUsdPrice() returns (int current) {
            return current;
        } catch {
            if (block.timestamp > dao.lastPriceAt() + SEAT_PRICE_MAX_AGE) revert Errors.SeatPriceTooOld();
            return dao.lastPrice();
        }
    }

    /// @dev The current TWAP, or the last accepted price, however old, if the feed cannot be read, so a dead feed stops
    ///      neither an election nor an application to one.
    function _priceOrLast() internal view returns (int) {
        try dao.getLatestUsdPrice() returns (int current) {
            return current;
        } catch {
            return dao.lastPrice();
        }
    }

    /// @dev The caller must hold `requiredUsd` of INV at price `p`, which must be at least the DAO's MIN_VALID_PRICE.
    ///      Returns that amount in INV (rounded up) and the price, for the fee.
    function _checkHolding(uint256 requiredUsd, int p) private view returns (uint256 required, uint256 price) {
        if (p < 0 || uint256(p) < dao.MIN_VALID_PRICE()) revert Errors.PriceBelowMinimum();
        price = uint256(p);
        required = _barAt(requiredUsd, int(price));
        if (dao.balanceOf(msg.sender) < required) revert Errors.InsufficientInvBalance();
    }

    /// @dev The caller pays `feeUsd` of INV at `price` (from unlocked tokens): half to the treasury, half burned.
    function _payFee(uint256 feeUsd, uint256 price) private {
        dao.collectInvFee(msg.sender, (feeUsd * 1e18) / price);
    }

    // --- Endorser votes ---
    // One vote for every Endorser decision. A new kind adds a Motion value, an id scoped to whatever must not carry
    // votes over (term, proposal nonce, ...), `_vote` (or `_record` after its own gate), `_passes` and its own execution.

    /// @dev Identifies one decision: its kind, its subject and the scope its votes belong to.
    function _motionId(Motion kind, uint256 subject, uint256 scope) private pure returns (bytes32) {
        return keccak256(abi.encode(kind, subject, scope));
    }

    /// @dev Removal of the E-CEO of `term`.
    function _removalId(uint256 term) private pure returns (bytes32) {
        return _motionId(Motion.CeoRemoval, 0, term);
    }

    /// @dev Voiding the successor elected in `epoch` (`electionEpoch` moves on with every elected successor).
    function _voidId(uint256 epoch) private pure returns (bytes32) {
        return _motionId(Motion.ElectedCeoVoid, 0, epoch);
    }

    /// @dev Appointment or dismissal of verifier `who` in the present vacancy. A term has at most one vacancy (only an
    ///      activation, which starts the next term, ends it), so `ceoTerm` tells vacancies apart.
    function _verifierId(address who, bool allowed) private view returns (bytes32) {
        Motion kind = allowed ? Motion.VerifierAppoint : Motion.VerifierDismiss;
        return _motionId(kind, uint256(uint160(who)), (ceoTerm << 128) | _verifierRound[who]);
    }

    /// @dev Cancellation of the revocation of `wallet`'s record that takes effect at `at`.
    function _revocationId(address wallet, uint256 at) private pure returns (bytes32) {
        return _motionId(Motion.RevocationCancel, uint256(uint160(wallet)), at);
    }

    /// @dev Cancellation of the latest feed proposal.
    function _feedCancelId() private view returns (bytes32) {
        return _motionId(Motion.FeedCancel, 0, dao.feedProposalNonce());
    }

    /// @dev The Endorsers' proposal of `newFeed`. Every feed proposal raises the nonce, so votes never carry over to a
    ///      later proposal of the same address; nor to a later E-CEO term.
    function _feedProposalId(address newFeed) private view returns (bytes32) {
        return _motionId(Motion.FeedProposal, uint256(uint160(newFeed)), (ceoTerm << 128) | dao.feedProposalNonce());
    }

    /// @dev The opening of CEO application `appId` to holder voting.
    function _applicationId(uint256 appId) private pure returns (bytes32) {
        return _motionId(Motion.CeoApplication, appId, 0);
    }

    /// @dev The opening of funding request `requestId` to holder voting.
    function _fundingId(uint256 requestId) private pure returns (bytes32) {
        return _motionId(Motion.Funding, requestId, 0);
    }

    /// @dev Vote `number` of the BuybackManager. It numbers payments, limit changes and pauses with one counter, so
    ///      their votes never mix.
    function _buybackId(uint256 number) private pure returns (bytes32) {
        return _motionId(Motion.Buyback, number, 0);
    }

    /// @dev The next brake change of funding request `requestId` asked by the E-CEO of the present term.
    function _brakeId(uint256 requestId) private view returns (bytes32) {
        return _motionId(Motion.ExchangeBrake, requestId, (ceoTerm << 128) | _brakeRound[requestId]);
    }

    /// @dev True when `account` has a vote on `id` cast from its present seat.
    function _hasVote(bytes32 id, address account) private view returns (bool) {
        return _motionVotes[id][account] == _seatsLeft[account] + 1;
    }

    /// @dev Record the caller's vote on `id` (the caller must be an eligible Endorser) and return the new tally.
    function _vote(bytes32 id) internal returns (uint256 eligible, uint256 votes) {
        if (!isEligibleEndorser(msg.sender)) revert Errors.OnlyEndorser();
        return _record(id, msg.sender);
    }

    /// @dev Record the vote of `account`, which the caller has checked to be an eligible Endorser.
    function _record(bytes32 id, address account) private returns (uint256 eligible, uint256 votes) {
        if (_hasVote(id, account)) revert Errors.EndorserAlreadyVoted();
        _motionVotes[id][account] = _seatsLeft[account] + 1;
        return _tally(id);
    }

    /// @dev The gate of the threshold votes: a seated Endorser that still holds its bar, with an error for each.
    function _requireEligibleSeat(address account) private view {
        if (!isEndorser(account)) revert Errors.OnlyEndorser();
        if (!isEligibleEndorser(account)) revert Errors.EndorserNotEligible();
    }

    /// @dev Withdraw the caller's vote on `id` and return the votes that still count.
    function _withdraw(bytes32 id) internal returns (uint256 votes) {
        if (!_hasVote(id, msg.sender)) revert Errors.NoRemovalVote();
        delete _motionVotes[id][msg.sender];
        (, votes) = _tally(id);
    }

    /// @dev Eligible Endorsers (seated and holding their bar) and how many of them have a current vote on `id`.
    ///      Votes of Endorsers that left or are below their bar do not count. One call reads all balances.
    function _tally(bytes32 id) internal view returns (uint256 eligible, uint256 votes) {
        address[] memory list = _activeEndorserList;
        uint256[] memory balances = dao.balancesOf(list);
        mapping(address => uint256) storage cast = _motionVotes[id];
        for (uint256 i = 0; i < list.length; i++) {
            address e = list[i];
            uint256 bar = endorserBarInv[e];
            if (bar != 0 && balances[i] >= bar) {
                eligible++;
                uint256 seat = cast[e];
                if (seat != 0 && seat == _seatsLeft[e] + 1) votes++;
            }
        }
    }

    /// @dev The pass rule: more than half of the eligible Endorsers and at least `floor` votes (0 for protective
    ///      cancels, `ceoRemovalVotes` for removal, the deployment floor for applications and funding requests).
    function _passes(uint256 eligible, uint256 votes, uint256 floor) private pure returns (bool) {
        return votes * 2 > eligible && votes >= floor;
    }

    // --- E-CEO elections ---

    /// @notice Submit yourself as a candidate for the CEO role.
    /// @dev The fee is non-refundable and must be paid from unlocked tokens (approve the DAO).
    ///      Requires the caller to be verified for the E-CEO role and to hold a minimum amount
    ///      of INV tokens equivalent to $25,000. That amount (`ceoHoldingInv`, rounded up at the application price) is
    ///      locked until the candidate is defeated, expired, closed as stale or voided, or takes office; the fee must
    ///      come from INV above it. The identity record must stay valid through both voting stages,
    ///      the longest anti-sniping extension and the activation delay; its expiry is stored and is the only thing that can end it for this election.
    ///      If the feed cannot be read, the DAO's last accepted price is used, however old it is, for the holding, the
    ///      MIN_VALID_PRICE check and the fee, so that a new E-CEO can always be elected to replace a dead feed.
    ///      Applying deletes the caller's voting proxy.
    function applyForCeo() external {
        uint256 until = whitelistManager.verificationExpiry(msg.sender, IdentityRoles.CEO);
        if (until == 0) revert Errors.NotVerified();
        if (until < block.timestamp + 2 * VOTING_PERIOD + MAX_EXTENSION + ELECTED_CEO_ACTIVATION_DELAY) {
            revert Errors.CeoRecordEndsTooSoon();
        }
        ceoVerifiedUntil[msg.sender] = until;
        if (electedCeo != address(0)) revert Errors.ElectedCeoPending();
        if (ceoStatus[msg.sender] != CeoStatus.None) revert Errors.CeoApplicationExists();

        (uint256 holding, uint256 price) = _checkHolding(CEO_REQUIRED_BALANCE_USD, _priceOrLast());
        // Locked before the fee, so the fee cannot be paid out of the holding.
        ceoHoldingInv[msg.sender] = holding;
        _syncGovernanceLock(msg.sender);
        _payFee(CEO_APPLICATION_FEE, price);

        uint256 id = nextCeoApplicationId++;
        CeoApplication storage app = ceoApplications[id];
        app.applicant = msg.sender;
        app.deadline = block.timestamp + VOTING_PERIOD;
        app.status = ProposalLib.ProposalStatus.Pending;
        ceoApplicationEpoch[id] = electionEpoch;
        _electionTimeAtApplication[id] = _electionTime();
        activeCeoApplication[msg.sender] = id;
        ceoStatus[msg.sender] = CeoStatus.Nominated;
        dao.clearVotingDelegate(msg.sender);
        emit EventLib.CeoApplicationCreated(id, msg.sender);
    }

    /// @dev Existing application only: ids start at 1, so 0 and ids not yet created revert.
    function _app(uint256 id) internal view returns (CeoApplication storage) {
        if (id == 0 || id >= nextCeoApplicationId) revert Errors.InvalidCeoApplicationId();
        return ceoApplications[id];
    }

    /// @dev Time that elections have been running since deployment, including the running one.
    function _electionTime() private view returns (uint256) {
        if (activeCeoElection == 0) return _pastElectionTime;
        return _pastElectionTime + block.timestamp - _electionOpenedAt;
    }

    /// @dev Deadline of the Endorser stage: VOTING_PERIOD after the application, not counting time in which an election ran.
    function _pendingDeadline(uint256 id, CeoApplication storage app) private view returns (uint256) {
        return app.deadline + _electionTime() - _electionTimeAtApplication[id];
    }

    /// @notice Deadline of the current stage of CEO application `id`. For a Pending one use this, not the stored
    ///         `deadline`: it moves back by the time elections have run since the application (and keeps moving while
    ///         one runs).
    function ceoApplicationDeadline(uint256 id) external view returns (uint256) {
        CeoApplication storage app = _app(id);
        if (app.status == ProposalLib.ProposalStatus.Pending) return _pendingDeadline(id, app);
        return app.deadline;
    }

    /// @notice Endorsers cast their vote on a pending CEO application. It opens for holder voting when the counted votes
    ///         are more than half of the eligible Endorsers and at least ENDORSER_VOTES_FOR_CEO_PASS. Only votes of
    ///         Endorsers seated and holding their bar at that moment count; a vote does not return on re-seating.
    ///         Only one election runs at a time: while another application is in its holder vote this reverts with
    ///         ElectionNotFinalized (after that vote's deadline, call finalizeCeoVote on `activeCeoElection` first),
    ///         and the Endorser stage's clock stands still.
    /// @param id Identifier of the CEO application.
    function voteOnCeoByEndorser(uint256 id) external {
        _requireEligibleSeat(msg.sender);
        CeoApplication storage app = _app(id);
        if (app.applicant == msg.sender) revert Errors.SelfVoting();
        if (app.status != ProposalLib.ProposalStatus.Pending) revert Errors.CeoProposalNotPending();
        if (_closeIfStale(id, app)) return;
        if (activeCeoElection != 0) revert Errors.ElectionNotFinalized();
        if (block.timestamp >= _pendingDeadline(id, app)) revert Errors.CeoVotingEnded();
        (uint256 eligible, uint256 votes) = _record(_applicationId(id), msg.sender);
        app.endorserVotes = votes;
        if (_passes(eligible, votes, ENDORSER_VOTES_FOR_CEO_PASS)) {
            app.status = ProposalLib.ProposalStatus.Active;
            app.deadline = block.timestamp + VOTING_PERIOD;
            activeCeoElection = id;
            _electionOpenedAt = block.timestamp;
            emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Active));
        }
    }

    /// @notice Whether `endorser` has a vote on CEO application `id` from its present seat (false once it leaves it).
    function ceoEndorsersVoted(uint256 id, address endorser) external view returns (bool) {
        return _hasVote(_applicationId(id), endorser);
    }

    // --- Funding request endorsement ---

    /// @notice Record an Endorser's vote on a pending funding request. FundingManagerContract only, which checks the
    ///         request itself.
    /// @param account The Endorser that voted; must be seated and holding its bar.
    /// @param requestId The funding request.
    /// @param floor Least counted votes that open it, on top of a majority of eligible Endorsers.
    /// @return opens True when the request now has enough counted votes to open.
    /// @return votes Votes of Endorsers that are eligible now.
    function endorseFunding(address account, uint256 requestId, uint256 floor) external returns (bool opens, uint256 votes) {
        if (msg.sender != _fundingManager) revert Errors.OnlyFundingManager();
        return _endorse(_fundingId(requestId), account, floor);
    }

    /// @dev Record the vote of `account`, an eligible Endorser, on `id`; whether it now passes, and its counted votes.
    function _endorse(bytes32 id, address account, uint256 floor) private returns (bool passes, uint256 votes) {
        _requireEligibleSeat(account);
        uint256 eligible;
        (eligible, votes) = _record(id, account);
        passes = _passes(eligible, votes, floor);
    }

    /// @notice Whether `endorser` has a vote on funding request `requestId` from its present seat.
    function fundingEndorsersVoted(uint256 requestId, address endorser) external view returns (bool) {
        return _hasVote(_fundingId(requestId), endorser);
    }

    /// @notice Record an Endorser's vote on a payment, a limit change or a pause of the BuybackManager. BuybackManager
    ///         only, which checks the matter itself. Votes count as for a funding request.
    /// @param account The Endorser that voted; must be seated and holding its bar.
    /// @param number The BuybackManager's number of the matter.
    /// @param floor Least counted votes, on top of a majority of eligible Endorsers.
    function endorseBuyback(address account, uint256 number, uint256 floor) external returns (bool passes, uint256 votes) {
        if (msg.sender != _buybackManager) revert Errors.OnlyBuybackWallet();
        return _endorse(_buybackId(number), account, floor);
    }

    /// @notice Whether `endorser` has a vote on matter `number` of the BuybackManager from its present seat.
    function buybackEndorsersVoted(uint256 number, address endorser) external view returns (bool) {
        return _hasVote(_buybackId(number), endorser);
    }

    /// @notice Votes on matter `number` of the BuybackManager that count now: voters still seated and holding their bar.
    function buybackVotesCounted(uint256 number) external view returns (uint256 votes) {
        (, votes) = _tally(_buybackId(number));
    }

    /// @notice Expire a pending CEO application if the deadline has passed without enough endorser votes.
    function expireCeoApplication(uint256 id) external {
        CeoApplication storage app = _app(id);
        if (app.status != ProposalLib.ProposalStatus.Pending) revert Errors.CeoProposalNotPending();
        // An application from before the last election is closed at any time (H-4).
        if (_closeIfStale(id, app)) return;
        if (block.timestamp < _pendingDeadline(id, app)) revert Errors.CeoVotingActive();
        app.status = ProposalLib.ProposalStatus.Defeated;
        _endCandidacy(app.applicant, CeoStatus.None);
        emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Defeated));
    }

    /// @notice Cast a user vote on an active CEO application. The ballot weighs by the holder's INV whatever its size;
    ///         the holder counts toward the election's minimum voters only if that INV is worth at least
    ///         MIN_CEO_VOTE_VALUE_USD now (TWAP, last accepted price if the feed is dead).
    ///         Anti-sniping: a ballot in the last ANTI_SNIPE_WINDOW that flips whether the candidate would be elected
    ///         (more in favour than against and at least MIN_CEO_VOTERS) extends the deadline by that window, up to
    ///         MAX_EXTENSION in total. The holder's INV stays locked at least until the latest possible deadline.
    /// @param id Identifier of the CEO application.
    /// @param inFavor True to vote in favour, false to vote against.
    /// @param tokenHolder Address whose voting power is used (can be a delegate).
    function voteOnCeoByUser(uint256 id, bool inFavor, address tokenHolder) external {
        CeoApplication storage app = _app(id);
        if (app.status != ProposalLib.ProposalStatus.Active) revert Errors.CeoProposalNotActive();
        if (block.timestamp >= app.deadline) revert Errors.CeoVotingEnded();
        // The DAO checks the proxy, locks the holder's balance and returns it as the ballot's weight. The lock must
        // outlast the election: the deadline can still grow by the unused extension allowance.
        uint256 used = ceoExtensionUsed[id];
        (address voter, uint256 power) = dao.prepareCeoBallot(msg.sender, tokenHolder, app.deadline + MAX_EXTENSION - used);
        bool electedBefore = _wouldElect(id, app); // result if voting closed now

        // Disallow self-vote (a revert also undoes the lock)
        if (app.applicant == voter) revert Errors.SelfVoting();
        if (ceoUsersVoted[id][voter]) revert Errors.CeoUserAlreadyVoted();

        ceoUsersVoted[id][voter] = true;
        if (power >= _barAt(MIN_CEO_VOTE_VALUE_USD, _priceOrLast())) ceoVoterCount[id]++;
        // Only the holder is marked: a delegate keeps its own CEO ballot (L-1).
        if (inFavor) app.userVotesFor += power;
        else app.userVotesAgainst += power;
        emit EventLib.Voted(id, voter, inFavor, power);

        // Anti-sniping. MAX_EXTENSION is a whole number of windows.
        if (
            used < MAX_EXTENSION && block.timestamp + ANTI_SNIPE_WINDOW >= app.deadline
                && _wouldElect(id, app) != electedBefore
        ) {
            ceoExtensionUsed[id] = used + ANTI_SNIPE_WINDOW;
            app.deadline += ANTI_SNIPE_WINDOW;
            emit EventLib.CeoDeadlineExtended(id, app.deadline);
        }
    }

    /// @dev The election's result as the ballots stand.
    function _wouldElect(uint256 id, CeoApplication storage app) private view returns (bool) {
        return app.userVotesFor > app.userVotesAgainst && ceoVoterCount[id] >= MIN_CEO_VOTERS;
    }

    // --- Finalization ---

    /// @notice Conclude an active CEO election once its voting period has ended. Anyone may call it; until then no
    ///         other application can enter the holder vote.
    /// @param id Identifier of the CEO application.
    function finalizeCeoVote(uint256 id) external {
        CeoApplication storage app = _app(id);
        if (app.status != ProposalLib.ProposalStatus.Active) revert Errors.CeoProposalNotActiveFinalization();
        if (block.timestamp < app.deadline) revert Errors.CeoVotingActive();
        _pastElectionTime = _electionTime();
        activeCeoElection = 0;

        if (_wouldElect(id, app)) {
            app.status = ProposalLib.ProposalStatus.Succeeded;
            ceoStatus[app.applicant] = CeoStatus.Elected;
            electedCeo = app.applicant;
            electedCeoTimestamp = block.timestamp;
            electionEpoch++;
            activeCeoApplication[app.applicant] = 0;
            _syncReleasePause();
        } else {
            app.status = ProposalLib.ProposalStatus.Defeated;
            _endCandidacy(app.applicant, CeoStatus.None);
        }
        emit EventLib.ProposalStatusUpdated(id, uint8(app.status));
    }

    /// @dev Closes a pending application from an older election epoch as Defeated and frees its applicant.
    ///      Returns true when it closed (the caller must then stop without reverting so the close persists).
    function _closeIfStale(uint256 id, CeoApplication storage app) private returns (bool) {
        if (ceoApplicationEpoch[id] == electionEpoch) return false;
        app.status = ProposalLib.ProposalStatus.Defeated;
        if (activeCeoApplication[app.applicant] == id) _endCandidacy(app.applicant, CeoStatus.None);
        emit EventLib.ProposalStatusUpdated(id, uint8(ProposalLib.ProposalStatus.Defeated));
        return true;
    }

    /// @dev The one place where a wallet stops being a candidate: defeated, expired or voided (`outcome` None), or
    ///      taking office (Active). Anything held for the length of a candidacy is released here.
    function _endCandidacy(address candidate, CeoStatus outcome) private {
        activeCeoApplication[candidate] = 0;
        ceoStatus[candidate] = outcome;
        delete ceoHoldingInv[candidate];
        _syncGovernanceLock(candidate);
    }

    /// @dev Voids the election of `elected`: the handover freeze ends and others may apply.
    function _voidElected(address elected) private {
        electedCeo = address(0);
        electedCeoTimestamp = 0;
        _endCandidacy(elected, CeoStatus.None);
        _syncReleasePause();
        emit EventLib.ElectedCeoVoided(elected);
    }

    /// @notice Activate the elected CEO after the mandatory waiting period.
    /// @dev Checks the verification expiry stored at application (O-1); if it passed the election is void (no revert) and the seat is open for new applications.
    function activateElectedCeo() external {
        if (electedCeo == address(0)) revert Errors.NoElectedCeo();
        if (block.timestamp < electedCeoTimestamp + ELECTED_CEO_ACTIVATION_DELAY) {
            revert Errors.ActivationNotReached();
        }
        address newCeo = electedCeo;
        if (block.timestamp >= ceoVerifiedUntil[newCeo]) {
            // Verification lapsed during the waiting period.
            _voidElected(newCeo);
            return;
        }
        electedCeo = address(0);
        _endCandidacy(newCeo, CeoStatus.Active);
        ceoTerm++; // verifier and access-logger appointments of earlier terms lapse
        // The outgoing E-CEO's own pending feed proposal ends with the term; the successor may propose at once.
        dao.endFeedTerm(pendingFeedCancelVotes(), true);
        _setCeo(newCeo);
        _syncReleasePause();
    }

    // --- E-CEO removal ---

    /// @notice Whether an Endorser has an open removal vote against the E-CEO of `term`. False once it withdraws or
    ///         leaves the seat; `ceoRemovalVotesCounted()` counts only voters that are eligible now.
    /// @param term The E-CEO term (`ceoTerm`).
    /// @param endorser The voter.
    function ceoRemovalVoted(uint256 term, address endorser) external view returns (bool) {
        return _hasVote(_removalId(term), endorser);
    }

    /// @notice Removal votes against the current E-CEO that count now: voters still seated and holding their bar.
    function ceoRemovalVotesCounted() external view returns (uint256 votes) {
        (, votes) = _tally(_removalId(ceoTerm));
    }

    /// @dev Remove the E-CEO when the counted votes are at least `ceoRemovalVotes` and more than half of the eligible Endorsers.
    function _removeCeoIfReached(address ceo, uint256 eligible, uint256 votes) internal returns (bool) {
        if (!_passes(eligible, votes, ceoRemovalVotes)) return false;
        _setCeo(address(0));
        _ceoRemovedAt = block.timestamp; // starts REMOVAL_SEAT_PAUSE
        _syncReleasePause();
        dao.endFeedTerm(pendingFeedCancelVotes(), false);
        emit EventLib.CeoRemoved(ceo, ceoTerm, votes);
        return true;
    }

    /// @notice An eligible Endorser votes to remove the current E-CEO. When the counted votes of this term are at least
    ///         `ceoRemovalVotes` and more than half of the eligible Endorsers, the seat becomes empty (the E-CEO role
    ///         ends and a feed proposal the E-CEO has pending is cancelled).
    /// @dev The seat stays empty until a later election is activated. Verifier appointments do not lapse on removal,
    ///      and while the seat is empty the Endorsers appoint and dismiss verifiers (`voteOnVacancyVerifier`), so a new
    ///      E-CEO applicant can be verified; only a successor's activation starts a new term.
    function voteToRemoveCeo() external {
        address ceo = currentCeo;
        if (ceo == address(0)) revert Errors.NoCeo();
        uint256 term = ceoTerm;
        (uint256 eligible, uint256 votes) = _vote(_removalId(term));
        emit EventLib.CeoRemovalVoted(ceo, msg.sender, term, votes);
        _removeCeoIfReached(ceo, eligible, votes);
    }

    /// @notice Withdraw the caller's removal vote against the current E-CEO (this term). The caller may vote again later.
    function withdrawCeoRemovalVote() external {
        address ceo = currentCeo;
        if (ceo == address(0)) revert Errors.NoCeo();
        uint256 term = ceoTerm;
        uint256 votes = _withdraw(_removalId(term));
        emit EventLib.CeoRemovalVoteWithdrawn(ceo, msg.sender, term, votes);
    }

    /// @notice Carry out a removal whose condition holds without a new vote (for example after the eligible count fell
    ///         or an Endorser re-bought its bar). Anyone may call it.
    function enactCeoRemoval() external {
        address ceo = currentCeo;
        if (ceo == address(0)) revert Errors.NoCeo();
        (uint256 eligible, uint256 votes) = _tally(_removalId(ceoTerm));
        if (!_removeCeoIfReached(ceo, eligible, votes)) revert Errors.RemovalNotReached();
    }

    // --- Voiding an elected successor ---

    /// @notice An eligible Endorser votes to void the elected successor during its activation delay. When the counted
    ///         votes are at least `ceoRemovalVotes` and more than half of the eligible Endorsers (the removal rule),
    ///         the election is void: the sitting E-CEO continues without the handover freeze and others may apply.
    function voteToVoidElectedCeo() external {
        address elected = _electedInDelay();
        uint256 epoch = electionEpoch;
        (uint256 eligible, uint256 votes) = _vote(_voidId(epoch));
        emit EventLib.ElectedCeoVoidVoted(elected, msg.sender, epoch, votes);
        _voidElectedIfReached(elected, eligible, votes);
    }

    /// @notice Withdraw the caller's vote to void the present elected successor. The caller may vote again later.
    function withdrawElectedCeoVoidVote() external {
        address elected = electedCeo;
        if (elected == address(0)) revert Errors.NoElectedCeo();
        uint256 epoch = electionEpoch;
        uint256 votes = _withdraw(_voidId(epoch));
        emit EventLib.ElectedCeoVoidVoteWithdrawn(elected, msg.sender, epoch, votes);
    }

    /// @notice Carry out a voiding whose condition holds without a new vote (for example after the eligible count
    ///         fell), during the activation delay. Anyone may call it.
    function enactElectedCeoVoid() external {
        address elected = _electedInDelay();
        (uint256 eligible, uint256 votes) = _tally(_voidId(electionEpoch));
        if (!_voidElectedIfReached(elected, eligible, votes)) revert Errors.VoidNotReached();
    }

    /// @notice Whether an Endorser has a vote to void the successor elected in `epoch`, from its present seat.
    /// @param epoch The election (`electionEpoch` while that successor is Elected).
    /// @param endorser The voter.
    function electedCeoVoidVoted(uint256 epoch, address endorser) external view returns (bool) {
        return _hasVote(_voidId(epoch), endorser);
    }

    /// @notice Votes to void the present elected successor that count now; 0 when there is none.
    function electedCeoVoidVotesCounted() external view returns (uint256 votes) {
        if (electedCeo != address(0)) (, votes) = _tally(_voidId(electionEpoch));
    }

    /// @dev The elected successor, while its activation delay runs.
    function _electedInDelay() private view returns (address elected) {
        elected = electedCeo;
        if (elected == address(0)) revert Errors.NoElectedCeo();
        if (block.timestamp >= electedCeoTimestamp + ELECTED_CEO_ACTIVATION_DELAY) revert Errors.ActivationDelayOver();
    }

    function _voidElectedIfReached(address elected, uint256 eligible, uint256 votes) private returns (bool) {
        if (!_passes(eligible, votes, ceoRemovalVotes)) return false;
        emit EventLib.ElectedCeoVoidedByEndorsers(elected, electionEpoch, votes);
        _voidElected(elected);
        return true;
    }

    // --- Verifiers while the E-CEO seat is empty ---

    /// @notice An eligible Endorser votes to appoint or dismiss a verifier while the E-CEO seat is empty. When the
    ///         counted votes are at least `ceoRemovalVotes` and more than half of the eligible Endorsers, it is done as
    ///         by the E-CEO's WhitelistManager.setVerifier: the appointment lapses at the next activation, a dismissal
    ///         ends the records the verifier made. Votes do not carry to a later vacancy, and carrying out either
    ///         decision on `who` clears the votes on both.
    /// @param who The verifier.
    /// @param allowed True to appoint, false to dismiss.
    function voteOnVacancyVerifier(address who, bool allowed) external {
        if (currentCeo != address(0)) revert Errors.CeoSeatNotEmpty();
        if (who == address(0)) revert Errors.InvalidAddress();
        (uint256 eligible, uint256 votes) = _vote(_verifierId(who, allowed));
        emit EventLib.VacancyVerifierVoted(who, msg.sender, allowed, ceoTerm, votes);
        if (_passes(eligible, votes, ceoRemovalVotes)) {
            _verifierRound[who]++;
            whitelistManager.setVerifierInVacancy(who, allowed);
        }
    }

    /// @notice Whether `endorser` has a vote, from its present seat, on the open motion of the present term to appoint
    ///         (`allowed` true) or dismiss `who`.
    function vacancyVerifierVoted(address who, bool allowed, address endorser) external view returns (bool) {
        return _hasVote(_verifierId(who, allowed), endorser);
    }

    /// @notice Votes on that motion that count now: voters still seated and holding their bar.
    function vacancyVerifierVotesCounted(address who, bool allowed) external view returns (uint256 votes) {
        (, votes) = _tally(_verifierId(who, allowed));
    }

    // --- Cancelling a revocation of an E-CEO-role record ---

    /// @notice An eligible Endorser votes to cancel the E-CEO's pending revocation of `wallet`'s record
    ///         (WhitelistManager.pendingRevocation). More than half of the eligible Endorsers cancel it, and the E-CEO
    ///         cannot revoke that wallet's E-CEO-role record again in this term. Votes are for this revocation only.
    function voteToCancelRevocation(address wallet) external {
        uint256 at = whitelistManager.pendingRevocation(wallet);
        if (at == 0) revert Errors.NoPendingRevocation();
        (uint256 eligible, uint256 votes) = _vote(_revocationId(wallet, at));
        emit EventLib.RevocationCancelVoted(wallet, msg.sender, at, votes);
        if (_passes(eligible, votes, 0)) whitelistManager.cancelRevocation(wallet);
    }

    /// @notice Whether `endorser` has a vote, from its present seat, to cancel the pending revocation of `wallet`.
    function revocationCancelVoted(address wallet, address endorser) external view returns (bool) {
        uint256 at = whitelistManager.pendingRevocation(wallet);
        return at != 0 && _hasVote(_revocationId(wallet, at), endorser);
    }

    /// @notice Votes to cancel the pending revocation of `wallet` that count now; 0 when none is pending.
    function revocationCancelVotesCounted(address wallet) external view returns (uint256 votes) {
        uint256 at = whitelistManager.pendingRevocation(wallet);
        if (at != 0) (, votes) = _tally(_revocationId(wallet, at));
    }

    // --- Daily conversion limit brake ---

    /// @notice The E-CEO asks to lower one request's daily conversion limit to 1% of its funded amount (`braked` true),
    ///         or to restore its own limit. Only for an executed request with INV-USD left to convert,
    ///         and not during a handover. Nothing changes until the Endorsers approve (voteOnExchangeBrake). The request
    ///         stays open until it is carried out or the E-CEO's term or seat ends.
    function openExchangeBrake(uint256 requestId, bool braked) external {
        if (msg.sender != currentCeo) revert Errors.OnlyCeo();
        if (electedCeo != address(0)) revert Errors.CeoHandoverFreeze();
        (, , , uint256 remaining) = dao.getExchangeState(requestId);
        if (remaining == 0) revert Errors.ExchangeDisabled();
        if (dao.exchangeBraked(requestId) == braked) revert Errors.ExchangeBrakeNotOpen();
        _brakeOpenedTerm[requestId] = ceoTerm + 1;
        emit EventLib.ExchangeBrakeOpened(requestId, braked, ceoTerm);
    }

    /// @notice An eligible Endorser approves the change the E-CEO opened; `braked` must name it. When the counted votes
    ///         are at least `ceoRemovalVotes` and more than half of the eligible Endorsers, the limit changes. Not
    ///         during a handover.
    function voteOnExchangeBrake(uint256 requestId, bool braked) external {
        if (electedCeo != address(0)) revert Errors.CeoHandoverFreeze();
        if (!exchangeBrakeOpen(requestId) || dao.exchangeBraked(requestId) == braked) revert Errors.ExchangeBrakeNotOpen();
        (uint256 eligible, uint256 votes) = _vote(_brakeId(requestId));
        emit EventLib.ExchangeBrakeVoted(requestId, msg.sender, braked, votes);
        if (_passes(eligible, votes, ceoRemovalVotes)) {
            delete _brakeOpenedTerm[requestId];
            _brakeRound[requestId]++;
            dao.setExchangeBrake(requestId, braked);
        }
    }

    /// @notice Whether the sitting E-CEO has a brake change open on `requestId`: the lifting if the request is braked
    ///         (the DAO's exchangeBraked), else the lowering.
    function exchangeBrakeOpen(uint256 requestId) public view returns (bool) {
        return currentCeo != address(0) && _brakeOpenedTerm[requestId] == ceoTerm + 1;
    }

    /// @notice Whether `endorser` has a vote, from its present seat, for the open brake change of `requestId`.
    function exchangeBrakeVoted(uint256 requestId, address endorser) external view returns (bool) {
        return _hasVote(_brakeId(requestId), endorser);
    }

    /// @notice Votes for the open brake change of `requestId` that count now; 0 when none is open.
    function exchangeBrakeVotesCounted(uint256 requestId) external view returns (uint256 votes) {
        if (exchangeBrakeOpen(requestId)) (, votes) = _tally(_brakeId(requestId));
    }

    // --- Price feed recovery ---

    /// @notice An eligible Endorser votes to propose `newFeed` as the price feed. Only while the E-CEO seat is empty or
    ///         the current feed is dead (its TWAP cannot be read), and while no proposal is stored (clear a lapsed one
    ///         with the DAO's activatePriceFeed). When the counted votes are at least `ceoRemovalVotes` and more than
    ///         half of the eligible Endorsers, it becomes the pending proposal, always on the 7-day emergency delay:
    ///         cancelPriceFeed can still cancel it and anyone activates it after the delay. The E-CEO cannot replace it.
    /// @dev The vote that passes reverts, as proposePriceFeed would, if `newFeed` gives no valid TWAP.
    function voteToProposeFeed(address newFeed) external {
        if (currentCeo != address(0)) {
            try dao.getLatestUsdPrice() {
                revert Errors.FeedRecoveryNotAllowed();
            } catch {}
        }
        if (dao.pendingFeed() != address(0)) revert Errors.FeedProposalPending();
        (uint256 eligible, uint256 votes) = _vote(_feedProposalId(newFeed));
        emit EventLib.FeedProposalVoted(newFeed, msg.sender, votes);
        if (_passes(eligible, votes, ceoRemovalVotes)) dao.proposeFeedByEndorsers(newFeed);
    }

    /// @notice Whether `endorser` has a vote, from its present seat, on the open motion to propose `newFeed`.
    function feedProposalVoted(address newFeed, address endorser) external view returns (bool) {
        return _hasVote(_feedProposalId(newFeed), endorser);
    }

    /// @notice Votes on the open motion to propose `newFeed` that count now: voters still seated and holding their bar.
    function feedProposalVotesCounted(address newFeed) external view returns (uint256 votes) {
        (, votes) = _tally(_feedProposalId(newFeed));
    }

    // --- Price feed cancel vote ---

    /// @notice An active Endorser votes to cancel the pending feed swap; more than half of the eligible Endorsers
    ///         (seated and holding their bar) cancel it.
    function cancelPriceFeed() external {
        if (dao.pendingFeed() == address(0)) revert Errors.NoPendingFeed();
        (uint256 eligible, uint256 votes) = _vote(_feedCancelId());
        if (_passes(eligible, votes, 0)) dao.cancelPendingFeed(votes);
    }

    /// @notice Eligible Endorsers and the counted cancel votes on the latest feed proposal (the DAO asks this
    ///         before it activates a feed).
    function feedTally() public view returns (uint256 eligible, uint256 cancels) {
        return _tally(_feedCancelId());
    }

    /// @notice Cancel votes on the pending feed proposal that still count (voters still seated and holding their bar).
    function pendingFeedCancelVotes() public view returns (uint256 cancels) {
        if (dao.pendingFeed() != address(0)) (, cancels) = feedTally();
    }

    // --- Endorser board ---

    /// @notice Register the caller as a potential endorser candidate.
    /// @dev Requires Endorser verification. Charges ENDORSER_APPLICATION_FEE (non-refundable, paid from unlocked tokens): half goes to the treasury, half is burned.
    function registerEndorserCandidate() external {
        if (!whitelistManager.isVerified(msg.sender, IdentityRoles.ENDORSER)) revert Errors.NotVerified();
        (, uint256 price) = _checkHolding(ENDORSER_REQUIRED_BALANCE_USD, dao.getLatestUsdPrice());
        _payFee(ENDORSER_APPLICATION_FEE, price);
        EndorserLib.registerCandidate(endorserCandidates, msg.sender);
    }

    /// @notice Attempt to join the active endorser set. While seated, the candidate cannot move its INV bar. Any seat needs support worth MIN_SEAT_SUPPORT_USD (TWAP; if the feed is dead, the last accepted price, which must then be at most SEAT_PRICE_MAX_AGE (7 days) old, else SeatPriceTooOld; INV needed rounded up). On a full board the candidate also needs strictly more support than the weakest member, whom it displaces. At most MAX_NEW_ENDORSERS candidates are seated in any NEW_ENDORSER_WINDOW (7 days), on empty seats too, first come, first served, and none for REMOVAL_SEAT_PAUSE (30 days) after an E-CEO was removed (NewEndorserLimit until nextSeatAt).
    ///      Anyone may call it. Backing a candidate implies a lock: on success, the INV of every holder that backs it at
    ///      this moment is locked, with that vote, for the DAO's SUPPORT_LOCK_PERIOD (30 days), unless an earlier seating of the candidate already locked that vote.
    ///      A candidate that left or was displaced cannot be seated again until that period from its last seating has passed (SupportLockActive).
    ///      Taking a seat deletes the candidate's voting proxy.
    /// @param candidate Address of the registered candidate trying to join.
    function challengeEndorser(address candidate) external {
        if (!whitelistManager.isVerified(candidate, IdentityRoles.ENDORSER)) revert Errors.EndorserNotEligible();
        // Bar in INV at the current price (TWAP; a recent last accepted price if the feed is dead), stored below.
        int p = _seatPrice();
        uint256 bar = _barAt(ENDORSER_REQUIRED_BALANCE_USD, p);
        if (dao.balanceOf(candidate) < bar) revert Errors.EndorserNotEligible();
        uint256 opensAt = nextSeatAt(); // read before the board changes
        // Support is only compared member by member when the board is full.
        uint256[] memory boardSupport;
        if (_activeEndorserList.length >= MAX_ACTIVE_ENDORSERS) boardSupport = dao.supportsOf(_activeEndorserList);
        address replaced = EndorserLib.challengeCandidate(
            endorserCandidates,
            _activeEndorserList,
            candidate,
            MAX_ACTIVE_ENDORSERS,
            boardSupport,
            dao.endorserSupport(candidate),
            _barAt(MIN_SEAT_SUPPORT_USD, p)
        );
        _countSeating(opensAt);
        if (replaced != address(0)) _dropEndorser(replaced);
        _seat(candidate, bar);
        dao.lockSupport(candidate);
    }

    /// @notice Allow an endorser to renounce their role, which frees its INV bar. Registration is cleared too: returning needs a new registration and fee, and counts as a new Endorser (MAX_NEW_ENDORSERS).
    function renounceEndorserShip() external {
        if (!isEndorser(msg.sender)) revert Errors.OnlyEndorser();
        emit EventLib.EndorserRenounced(msg.sender, endorserCandidates[msg.sender].active);
        // Always remove the core role for any endorser
        _dropEndorser(msg.sender);
        // Returning later means registering again (and paying the fee)
        endorserCandidates[msg.sender].registered = false;

        // If the endorser was active, also clean up their active status and remove them from the list
        if (endorserCandidates[msg.sender].active) {
            endorserCandidates[msg.sender].active = false;

            // Remove from active list
            for (uint256 i = 0; i < _activeEndorserList.length; i++) {
                if (_activeEndorserList[i] == msg.sender) {
                    _activeEndorserList[i] = _activeEndorserList[_activeEndorserList.length - 1];
                    _activeEndorserList.pop();
                    break;
                }
            }
        }
    }

    /// @notice Earliest time the next candidate can be seated; a time in the past means now. After the removal of an
    ///         E-CEO it includes REMOVAL_SEAT_PAUSE while that pause applies, so it can become earlier when the board
    ///         shrinks or the price feed stops.
    function nextSeatAt() public view returns (uint256 at) {
        at = _seatedAt[_seatingSlot] + NEW_ENDORSER_WINDOW;
        uint256 pauseEnd = _ceoRemovedAt + REMOVAL_SEAT_PAUSE;
        if (block.timestamp < pauseEnd && pauseEnd > at) {
            (uint256 eligible, ) = _tally(bytes32(0));
            if (eligible >= ENDORSER_VOTES_FOR_CEO_PASS) {
                try dao.getLatestUsdPrice() {
                    at = pauseEnd;
                } catch {}
            }
        }
    }

    /// @dev Records a seating; reverts before `opensAt`, the value of nextSeatAt() before this seating.
    function _countSeating(uint256 opensAt) private {
        if (block.timestamp < opensAt) revert Errors.NewEndorserLimit();
        _seatedAt[_seatingSlot] = block.timestamp;
        _seatingSlot = (_seatingSlot + 1) % MAX_NEW_ENDORSERS;
    }

    /// @dev Give `account` a seat: store its bar, lock it, and delete the proxy an Endorser may not have.
    function _seat(address account, uint256 bar) private {
        endorserBarInv[account] = bar;
        _syncGovernanceLock(account);
        dao.clearVotingDelegate(account);
    }

    /// @dev Take away the seat of `account`: its stored bar (the seat itself) with the lock on it and, through the
    ///      seat count, every motion vote it has cast (none may return on re-seating).
    function _dropEndorser(address account) internal {
        delete endorserBarInv[account];
        _seatsLeft[account]++;
        _syncGovernanceLock(account);
    }
}
