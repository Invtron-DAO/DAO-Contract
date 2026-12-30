//BuybackManager.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IInvtronDao.sol";
import "./interfaces/IGovernanceManager.sol";
import "./interfaces/IFundingManager.sol";
import "./interfaces/IUniswapV2.sol";
import "./libraries/Errors.sol";
import "./libraries/EventLib.sol";
import "./libraries/ProposalLib.sol";

/**
 * @title BuybackManager
 * @notice Payments from funded startups, and the INV purchases made with them. A startup files what it owes (the DAO's
 *         share of a year's profit, or of the price when it is sold), the Endorsers and the E-CEO approve it, anyone
 *         pays it in the stablecoin, and this contract buys INV with it in small purchases and burns it.
 * @dev The stablecoin that comes in can leave in one way only: into the stablecoin/INV pool, for INV that is burned in
 *      the same transaction. No role can take out the stablecoin or the INV, or change the pool, the stablecoin or the
 *      token. The chain proves that a startup paid what was approved, not that this was all it owed.
 *
 *      Deploy this before the DAO, which takes its address as buybackWallet, then call setDao. INV is the DAO itself, so
 *      the pool can only be created afterwards; until then payments are accepted and purchases wait.
 *
 *      Filings, limit changes and pause votes are numbered by one counter, so their Endorser votes never mix.
 */
contract BuybackManager is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- Times ---
    /// @notice Time the Endorsers have to approve a filing, a limit change or a pause.
    uint256 public constant ENDORSER_PERIOD = 72 hours;
    /// @notice Time the E-CEO has to confirm or reject a filing the Endorsers approved. It does not run while no E-CEO
    ///         can act (GovernanceManager.releasePause).
    uint256 public constant CEO_PERIOD = 7 days;
    /// @notice Time to pay a confirmed filing before it is overdue. An overdue filing can still be paid.
    uint256 public constant PAYMENT_PERIOD = 30 days;
    /// @notice Longest pause of the purchases, and the least time between the end of one and the next by the same side
    ///         (the E-CEO, or the Endorsers).
    uint256 public constant MAX_PAUSE = 7 days;
    uint256 public constant PAUSE_COOLDOWN = 7 days;
    /// @notice Most filings one call of voteOnFilings or confirmFilings takes. A vote on this many by a full board of 50
    ///         has to fit into one transaction, which Ethereum limits to 16,777,216 gas.
    uint256 public constant MAX_FILINGS_PER_CALL = 50;

    // --- Purchase rules ---
    uint256 private constant BPS = 10000;
    /// @notice Largest share of the pool's stablecoin one purchase may use: 0.25%. It has to stay below the pool fee
    ///         (0.3%), or trading around a purchase would pay.
    uint256 public constant POOL_SHARE_BPS = 25;
    /// @notice Smallest purchase, in whole dollars, except for the end of a payment.
    uint256 public constant MIN_PURCHASE_USD = 100;
    /// @notice Bounds of the limits the E-CEO and the Endorsers can change together.
    uint256 public constant MAX_PURCHASE_LOWEST_USD = 1000;
    uint256 public constant MAX_PURCHASE_HIGHEST_USD = 25000;
    uint256 public constant INTERVAL_LOWEST = 1 hours;
    uint256 public constant INTERVAL_HIGHEST = 24 hours;
    uint256 public constant PREMIUM_LOWEST_BPS = 100;
    uint256 public constant PREMIUM_HIGHEST_BPS = 300;
    /// @notice Jump guard: purchases wait while the reference price is more than 10% above `guardPrice`, plus 10% for
    ///         each day of its age, of which at most two days count.
    uint256 public constant GUARD_STEP_BPS = 1000;
    uint256 public constant GUARD_MAX_AGE = 2 days;
    /// @notice `guardPrice` moves at most once in this time.
    uint256 public constant GUARD_INTERVAL = 1 days;
    /// @notice Gas that must be left for the purchase that follows a payment.
    uint256 public constant PURCHASE_GAS = 1_000_000;

    // --- Fixed at deployment ---
    /// @notice Address that deployed this contract; the only one allowed to call setDao.
    address public immutable deployer;
    IERC20 public immutable stablecoin;
    /// @notice The Uniswap v2 factory. It has one pool for two tokens, so nobody can point this contract at another one.
    IUniswapV2Factory public immutable factory;
    /// @dev One dollar in stablecoin units, and the factor from stablecoin units to 18 decimals.
    uint256 private immutable _dollar;
    uint256 private immutable _to18;

    // --- Wiring (setDao, once) ---
    /// @notice The DAO, which is also the INV token.
    IInvtronDao public dao;
    IGovernanceManager public governance;
    IFundingManager public fundingManager;

    // --- Filings ---
    /// @dev `Overdue` is never stored: it is a Confirmed filing past its payment date (see `getFiling`).
    enum FilingStatus { None, Pending, Endorsed, Confirmed, Paid, Closed, Rejected, Expired, Overdue }

    /// @param requestId The funding request it belongs to.
    /// @param amount Amount owed, in stablecoin units. Zero only for a last filing: the startup returns nothing.
    /// @param left Paid money that has not bought INV yet.
    /// @param invBurned INV bought with this payment and burned.
    /// @param evidenceHash Hash of the off-chain evidence.
    /// @param filer The startup, or the E-CEO that filed for it.
    /// @param byCeo True when the E-CEO filed it.
    /// @param last The startup's last payment: paying it closes the request.
    /// @param status Stored status; `getFiling` gives the present one.
    struct Filing {
        uint256 requestId;
        uint256 amount;
        uint256 left;
        uint256 invBurned;
        bytes32 evidenceHash;
        address filer;
        bool byCeo;
        bool last;
        FilingStatus status;
        uint64 filedAt;
        uint64 endorsedAt;
        uint64 confirmedAt;
        uint64 paidAt;
    }

    /// @notice Results of a funding request. Amounts in stablecoin units, INV with 18 decimals, dates 0 until they happen.
    ///         `closedAt` is when its first last filing was paid, or confirmed with the amount zero. It is a record only.
    struct RequestTotals {
        uint256 paidIn;
        uint256 spent;
        uint256 invBurned;
        uint64 firstPaidAt;
        uint64 lastPaidAt;
        uint64 closedAt;
    }

    /// @notice Number of the next filing, limit proposal or pause vote. Starts at 1.
    uint256 public nextNumber = 1;
    mapping(uint256 => Filing) private _filings;
    /// @notice Request id => filed by the E-CEO => its latest filing. It blocks a new one only while it is open.
    mapping(uint256 => mapping(bool => uint256)) public latestFiling;
    mapping(uint256 => RequestTotals) private _totals;

    // --- Queue and purchases ---
    /// @dev Numbers of the paid filings, oldest first; `_head` is the oldest with money left.
    uint256[] private _queue;
    uint256 private _head;
    /// @notice Paid stablecoin that has not bought INV yet. Stablecoin sent here in any other way is not counted.
    uint256 public waiting;
    /// @notice Time of the last purchase; 0 before the first.
    uint256 public lastPurchaseAt;
    /// @notice The jump guard's price (18 decimals) and its date.
    uint256 public guardPrice;
    uint256 public guardPriceAt;

    // --- Limits ---
    /// @notice Largest purchase, in stablecoin units.
    uint256 public maxPurchase;
    /// @notice Least time between two purchases.
    uint256 public purchaseInterval = 3 hours;
    /// @notice Most a purchase may pay above the reference price, pool fee and price movement included.
    uint256 public maxPremiumBps = 200;

    enum Limit { MaxPurchase, Interval, Premium }

    /// @param limit Which limit.
    /// @param value Its new value: whole dollars, seconds or basis points.
    /// @param term `ceoTerm` of the E-CEO that proposed it.
    /// @param deadline End of the vote; 0 for a number that is not a limit proposal.
    /// @param done True once it was carried out.
    struct LimitProposal {
        Limit limit;
        uint256 value;
        uint256 term;
        uint64 deadline;
        bool done;
    }
    mapping(uint256 => LimitProposal) public limitProposals;
    /// @notice The latest proposal for each limit. A new one replaces the one before.
    mapping(Limit => uint256) public latestLimitProposal;

    // --- Pauses ---
    /// @notice End of the latest pause by the E-CEO and by the Endorsers; 0 when there was none.
    uint256 public ceoPausedUntil;
    uint256 public endorserPausedUntil;
    /// @notice The Endorsers' running pause vote and its end; 0 when none was opened since the last pause they made.
    uint256 public pauseVote;
    uint256 public pauseVoteEndsAt;

    /// @notice Why no purchase can run now. The first reason that applies, in this order.
    enum Blocked { None, NothingWaiting, Paused, TooSoon, NoValidPrice, PriceJump, NoPool, PoolTooThin, PriceTooHigh }
    error PurchaseBlocked(Blocked reason);

    /// @dev Everything about the next purchase, worked out in one place for `buyBack` and `purchaseStatus`.
    struct Plan {
        Blocked blocked;
        uint256 number; // filing whose money is next
        uint256 size; // stablecoin to spend
        uint256 refPrice;
        uint256 newGuardPrice; // 0: the guard price does not move
        uint256 expectedInv;
        uint256 minInv;
        address pair;
        bool stableIsToken0;
    }

    event DaoSet(address indexed dao);

    constructor(address stablecoin_, address factory_) {
        if (stablecoin_ == address(0) || factory_ == address(0)) revert Errors.ZeroAddress();
        if (stablecoin_.code.length == 0 || factory_.code.length == 0) revert Errors.InvalidAddress();
        uint8 decimals = IERC20Metadata(stablecoin_).decimals();
        if (decimals > 18) revert Errors.InvalidSettings();
        // A factory without getPair would leave every purchase stuck for good.
        IUniswapV2Factory(factory_).getPair(stablecoin_, address(this));
        deployer = msg.sender;
        stablecoin = IERC20(stablecoin_);
        factory = IUniswapV2Factory(factory_);
        _dollar = 10 ** decimals;
        _to18 = 10 ** (18 - decimals);
        maxPurchase = 10000 * 10 ** decimals;
    }

    /// @notice One-time wiring of the DAO, which must name this contract as its buybackWallet. Deployer only.
    /// @dev The jump guard starts at the price the DAO recorded at its deployment.
    function setDao(address _dao) external {
        if (msg.sender != deployer) revert Errors.OnlyDeployer();
        if (address(dao) != address(0)) revert Errors.DaoAlreadySet();
        if (_dao == address(0)) revert Errors.DaoAddressZero();
        dao = IInvtronDao(_dao);
        if (dao.buybackWallet() != address(this)) revert Errors.BuybackMismatch();
        governance = IGovernanceManager(dao.governance());
        fundingManager = IFundingManager(dao.fundingManager());
        guardPrice = uint256(dao.lastPrice());
        guardPriceAt = block.timestamp;
        emit DaoSet(_dao);
    }

    // --- Internal guards ---

    /// @dev The sitting E-CEO, and not while an elected successor waits for activation.
    function _onlyCeoNoHandover() private view {
        (address ceo, address elected) = governance.ceoSeat();
        if (msg.sender != ceo) revert Errors.OnlyCeo();
        if (elected != address(0)) revert Errors.CeoHandoverFreeze();
    }

    /// @dev Record the caller's vote on matter `number`: an eligible Endorser, once. It passes with more than half of the
    ///      eligible Endorsers and at least as many votes as open a funding request.
    function _endorse(uint256 number) private returns (bool passes, uint256 votes) {
        return governance.endorseBuyback(msg.sender, number, fundingManager.ENDORSER_VOTES_FOR_FUNDING_PASS());
    }

    // --- Filing and approval ---

    /// @notice File a payment for an Executed funding request. The startup files; the E-CEO may file for a startup that
    ///         no longer can (not during a handover). Each of the two can have one open filing per request. No fee.
    /// @param requestId The funding request.
    /// @param amount What the startup owes, in stablecoin units. Zero only with `last`: it returns nothing.
    /// @param last True for the startup's last payment.
    /// @param evidenceHash Hash of the off-chain evidence, not zero.
    /// @return number The filing's number.
    function filePayment(uint256 requestId, uint256 amount, bool last, bytes32 evidenceHash)
        external
        returns (uint256 number)
    {
        if (requestId >= fundingManager.nextFundingRequestId()) revert Errors.InvalidFundingId();
        if (fundingManager.fundingStatus(requestId) != uint8(ProposalLib.ProposalStatus.Executed)) {
            revert Errors.FundingRequestNotExecuted();
        }
        bool byCeo = msg.sender != fundingManager.proposerOf(requestId);
        if (byCeo) {
            (address ceo, address elected) = governance.ceoSeat();
            if (msg.sender != ceo) revert Errors.OnlyStartupOrCeo();
            if (elected != address(0)) revert Errors.CeoHandoverFreeze();
        }
        if (amount == 0 && !last) revert Errors.ZeroAmount();
        if (evidenceHash == bytes32(0)) revert Errors.ZeroHash();

        uint256 previous = latestFiling[requestId][byCeo];
        if (previous != 0) {
            (FilingStatus st, ) = _present(_filings[previous]);
            if (st == FilingStatus.Pending || st == FilingStatus.Endorsed || st == FilingStatus.Confirmed) {
                revert Errors.FilingOpen();
            }
            if (st == FilingStatus.Expired) _expire(previous);
        }

        number = nextNumber++;
        latestFiling[requestId][byCeo] = number;
        Filing storage f = _filings[number];
        f.requestId = requestId;
        f.amount = amount;
        f.evidenceHash = evidenceHash;
        f.filer = msg.sender;
        f.byCeo = byCeo;
        f.last = last;
        f.status = FilingStatus.Pending;
        f.filedAt = uint64(block.timestamp);
        emit EventLib.PaymentFiled(number, requestId, msg.sender, byCeo, amount, last, evidenceHash);
    }

    /// @notice An eligible Endorser approves a filing, within ENDORSER_PERIOD. Not the startup's own wallet.
    function voteOnFiling(uint256 number) external {
        (Filing storage f, FilingStatus st) = _filing(number);
        if (fundingManager.proposerOf(f.requestId) == msg.sender) revert Errors.SelfVoting();
        if (st != FilingStatus.Pending) revert Errors.FilingNotPending();
        _voteOn(number, f);
    }

    /// @notice Approve several filings in one transaction, each as voteOnFiling does. One that voteOnFiling would refuse is
    ///         skipped, because another Endorser may just have given the deciding vote: FilingVoted tells which got the vote.
    ///         A caller that is not an eligible Endorser fails.
    /// @param numbers At most MAX_FILINGS_PER_CALL.
    function voteOnFilings(uint256[] calldata numbers) external {
        if (numbers.length > MAX_FILINGS_PER_CALL) revert Errors.TooManyFilings();
        if (!governance.isEndorser(msg.sender)) revert Errors.OnlyEndorser();
        if (!governance.isEligibleEndorser(msg.sender)) revert Errors.EndorserNotEligible();
        for (uint256 i = 0; i < numbers.length; i++) {
            uint256 number = numbers[i];
            Filing storage f = _filings[number];
            (FilingStatus st, ) = _present(f);
            if (
                st == FilingStatus.Pending && fundingManager.proposerOf(f.requestId) != msg.sender
                    && !governance.buybackEndorsersVoted(number, msg.sender)
            ) _voteOn(number, f);
        }
    }

    /// @dev The caller's vote on filing `number`, which is Pending and not of the caller's own startup.
    function _voteOn(uint256 number, Filing storage f) private {
        (bool passes, uint256 votes) = _endorse(number);
        emit EventLib.FilingVoted(number, f.requestId, msg.sender, votes);
        if (passes) {
            f.status = FilingStatus.Endorsed;
            f.endorsedAt = uint64(block.timestamp);
            emit EventLib.FilingEndorsed(number, f.requestId, votes);
        }
    }

    /// @notice The E-CEO confirms a filing the Endorsers approved, within CEO_PERIOD. It can then be paid. A last filing
    ///         with the amount zero closes the request at once.
    function confirmFiling(uint256 number) external {
        _confirm(number, _endorsedForCeo(number));
    }

    /// @notice The E-CEO confirms several filings in one transaction, each as confirmFiling does. One that confirmFiling
    ///         would refuse is skipped: FilingConfirmed tells which were confirmed. Anyone else fails, and so does the E-CEO
    ///         during a handover.
    /// @param numbers At most MAX_FILINGS_PER_CALL.
    function confirmFilings(uint256[] calldata numbers) external {
        if (numbers.length > MAX_FILINGS_PER_CALL) revert Errors.TooManyFilings();
        _onlyCeoNoHandover();
        for (uint256 i = 0; i < numbers.length; i++) {
            Filing storage f = _filings[numbers[i]];
            (FilingStatus st, ) = _present(f);
            if (st == FilingStatus.Endorsed) _confirm(numbers[i], f);
        }
    }

    /// @dev Confirm filing `number`, whose present status is Endorsed.
    function _confirm(uint256 number, Filing storage f) private {
        f.confirmedAt = uint64(block.timestamp);
        if (f.amount == 0) {
            f.status = FilingStatus.Closed;
            emit EventLib.FilingConfirmed(number, f.requestId, 0);
            _close(number, f.requestId);
        } else {
            f.status = FilingStatus.Confirmed;
            emit EventLib.FilingConfirmed(number, f.requestId, block.timestamp + PAYMENT_PERIOD);
        }
    }

    /// @notice The E-CEO rejects a filing the Endorsers approved, within CEO_PERIOD. A new one can be made.
    /// @param reason Short reason code (bytes32) published in the event.
    function rejectFiling(uint256 number, bytes32 reason) external {
        Filing storage f = _endorsedForCeo(number);
        f.status = FilingStatus.Rejected;
        emit EventLib.FilingRejected(number, f.requestId, reason);
    }

    function _endorsedForCeo(uint256 number) private view returns (Filing storage f) {
        _onlyCeoNoHandover();
        FilingStatus st;
        (f, st) = _filing(number);
        if (st != FilingStatus.Endorsed) revert Errors.FilingNotEndorsed();
    }

    /// @notice Record that a filing expired: no approval in time. Anyone may call it. It is not needed for a new filing,
    ///         which does the same.
    function expireFiling(uint256 number) external {
        (Filing storage f, FilingStatus st) = _filing(number);
        if (st != FilingStatus.Expired || f.status == FilingStatus.Expired) revert Errors.FilingNotLapsed();
        _expire(number);
    }

    /// @dev Store the expiry of a filing whose present status is Expired, once.
    function _expire(uint256 number) private {
        Filing storage f = _filings[number];
        if (f.status == FilingStatus.Expired) return;
        f.status = FilingStatus.Expired;
        emit EventLib.FilingExpired(number, f.requestId);
    }

    /// @dev The first closing counts; later filings and payments are still possible and do not move the date.
    function _close(uint256 number, uint256 requestId) private {
        RequestTotals storage t = _totals[requestId];
        if (t.closedAt != 0) return;
        t.closedAt = uint64(block.timestamp);
        emit EventLib.RequestClosed(requestId, number, t.paidIn);
    }

    /// @dev An existing filing and its present status.
    function _filing(uint256 number) private view returns (Filing storage f, FilingStatus st) {
        f = _filings[number];
        if (f.status == FilingStatus.None) revert Errors.InvalidFiling();
        (st, ) = _present(f);
    }

    /// @dev The status of `f` now and the deadline of its present step (0: none). While no E-CEO can act, the deadline of
    ///      an Endorsed filing that is still open keeps moving, so it does not expire. One that had expired before stays
    ///      expired.
    function _present(Filing storage f) private view returns (FilingStatus st, uint256 deadline) {
        st = f.status;
        if (st == FilingStatus.Pending) {
            deadline = f.filedAt + ENDORSER_PERIOD;
            if (block.timestamp >= deadline) st = FilingStatus.Expired;
        } else if (st == FilingStatus.Endorsed) {
            (uint256 paused, ) = governance.releasePause(f.endorsedAt);
            deadline = f.endorsedAt + CEO_PERIOD + paused;
            if (block.timestamp > deadline) st = FilingStatus.Expired;
        } else if (st == FilingStatus.Confirmed) {
            deadline = f.confirmedAt + PAYMENT_PERIOD;
            if (block.timestamp > deadline) st = FilingStatus.Overdue;
        }
    }

    // --- Payment ---

    /// @notice Pay a confirmed filing, in full and once. Anyone may pay it, also when it is overdue: the money can only buy
    ///         and burn INV. Approve this contract for the stablecoin first.
    /// @dev Tries one purchase at once, under the usual rules. If that cannot run, the payment still stands. It needs
    ///      PURCHASE_GAS for that: with less, the purchase could run out of gas unnoticed, and a wallet's gas estimate would
    ///      land exactly there. Gas that is not used is not paid for.
    /// @param amount Must be the approved amount.
    function payFiling(uint256 number, uint256 amount) external nonReentrant {
        (Filing storage f, FilingStatus st) = _filing(number);
        if (st != FilingStatus.Confirmed && st != FilingStatus.Overdue) revert Errors.FilingNotPayable();
        if (amount != f.amount) revert Errors.WrongPaymentAmount();
        uint256 requestId = f.requestId;
        f.status = FilingStatus.Paid;
        f.paidAt = uint64(block.timestamp);
        f.left = amount;
        _queue.push(number);
        waiting += amount;
        RequestTotals storage t = _totals[requestId];
        t.paidIn += amount;
        if (t.firstPaidAt == 0) t.firstPaidAt = uint64(block.timestamp);
        t.lastPaidAt = uint64(block.timestamp);

        uint256 before = stablecoin.balanceOf(address(this));
        stablecoin.safeTransferFrom(msg.sender, address(this), amount);
        if (stablecoin.balanceOf(address(this)) != before + amount) revert Errors.WrongPaymentAmount();

        emit EventLib.FilingPaid(number, requestId, msg.sender, amount, f.last);
        if (f.last) _close(number, requestId);
        if (gasleft() < PURCHASE_GAS) revert Errors.NotEnoughGas();
        try this.purchaseAfterPayment() {} catch {}
    }

    /// @dev Only for payFiling, which holds the reentrancy lock and catches a failure.
    function purchaseAfterPayment() external {
        if (msg.sender != address(this)) revert Errors.OnlySelf();
        _purchase();
    }

    // --- Purchases ---

    /// @notice Make one purchase: spend money of the oldest payment that has some left on INV in the pool and burn that
    ///         INV. Anyone may call it; there is no reward. Reverts PurchaseBlocked with the reason when none can run.
    /// @return bought False when the call only moved the jump guard's price: the reference price is above the allowed
    ///         jump, so nothing was bought. That does not count as a purchase.
    function buyBack() external nonReentrant returns (bool bought) {
        return _purchase();
    }

    function _purchase() private returns (bool) {
        Plan memory p = _plan();
        if (p.newGuardPrice != 0) {
            guardPrice = p.newGuardPrice;
            guardPriceAt = block.timestamp;
            emit EventLib.GuardPriceMoved(p.newGuardPrice, p.refPrice);
            if (p.blocked == Blocked.PriceJump) return false;
        }
        if (p.blocked != Blocked.None) revert PurchaseBlocked(p.blocked);

        Filing storage f = _filings[p.number];
        uint256 requestId = f.requestId;
        RequestTotals storage t = _totals[requestId];
        uint256 left = f.left - p.size;
        f.left = left;
        if (left == 0) _head++;
        waiting -= p.size;
        t.spent += p.size;
        lastPurchaseAt = block.timestamp;

        IERC20 inv = IERC20(address(dao));
        uint256 before = inv.balanceOf(address(this));
        stablecoin.safeTransfer(p.pair, p.size);
        IUniswapV2Pair(p.pair).swap(
            p.stableIsToken0 ? 0 : p.expectedInv, p.stableIsToken0 ? p.expectedInv : 0, address(this), ""
        );
        // Counted from what arrived, so INV that was sent here before is neither burned nor credited.
        uint256 received = inv.balanceOf(address(this)) - before;
        if (received < p.minInv) revert PurchaseBlocked(Blocked.PriceTooHigh);

        f.invBurned += received;
        t.invBurned += received;
        dao.burnForBuyback(requestId, received);
        emit EventLib.BuybackPurchase(p.number, requestId, p.size, received, p.refPrice, left);
        return true;
    }

    /// @dev The next purchase as things stand, or the first reason why it cannot run.
    function _plan() private view returns (Plan memory p) {
        if (waiting == 0) return _stop(p, Blocked.NothingWaiting);
        p.number = _queue[_head];
        if (block.timestamp < pausedUntil()) return _stop(p, Blocked.Paused);
        if (lastPurchaseAt != 0 && block.timestamp < lastPurchaseAt + purchaseInterval) return _stop(p, Blocked.TooSoon);
        try dao.buybackReferencePrice() returns (uint256 price) {
            p.refPrice = price;
        } catch {}
        if (p.refPrice == 0) return _stop(p, Blocked.NoValidPrice);

        // Jump guard. The stored price follows the reference once a day, up to the allowed jump.
        uint256 age = block.timestamp - guardPriceAt;
        uint256 highest = guardPriceLimit();
        if (age >= GUARD_INTERVAL) p.newGuardPrice = p.refPrice < highest ? p.refPrice : highest;
        if (p.refPrice > highest) return _stop(p, Blocked.PriceJump);

        p.pair = factory.getPair(address(stablecoin), address(dao));
        if (p.pair == address(0)) return _stop(p, Blocked.NoPool);
        (uint112 reserve0, uint112 reserve1, ) = IUniswapV2Pair(p.pair).getReserves();
        p.stableIsToken0 = address(stablecoin) < address(dao);
        (uint256 stableReserve, uint256 invReserve) =
            p.stableIsToken0 ? (uint256(reserve0), uint256(reserve1)) : (uint256(reserve1), uint256(reserve0));

        // The smallest of three: the share of the pool, the largest purchase, and the money left in this payment.
        uint256 size = (stableReserve * POOL_SHARE_BPS) / BPS;
        if (size < MIN_PURCHASE_USD * _dollar) return _stop(p, Blocked.PoolTooThin);
        if (size > maxPurchase) size = maxPurchase;
        uint256 left = _filings[p.number].left;
        if (size > left) size = left;
        p.size = size;

        // Uniswap v2: constant product after a 0.3% fee on what comes in.
        uint256 paidNet = size * 997;
        p.expectedInv = (paidNet * invReserve) / (stableReserve * 1000 + paidNet);
        // Least INV: `size` at the worst allowed price, rounded up. The stablecoin counts as one dollar.
        uint256 worst = p.refPrice * (BPS + maxPremiumBps);
        p.minInv = (size * _to18 * 1e18 * BPS + worst - 1) / worst;
        if (p.expectedInv < p.minInv) return _stop(p, Blocked.PriceTooHigh);
    }

    function _stop(Plan memory p, Blocked reason) private pure returns (Plan memory) {
        p.blocked = reason;
        return p;
    }

    // --- Pauses ---

    /// @notice The E-CEO pauses the purchases (not during a handover), and not again until PAUSE_COOLDOWN after the last
    ///         pause by an E-CEO ended. Payments are still accepted.
    /// @param duration Seconds, at most MAX_PAUSE.
    function pausePurchases(uint256 duration) external {
        _onlyCeoNoHandover();
        if (duration == 0 || duration > MAX_PAUSE) revert Errors.InvalidPause();
        _requireCooldownOver(ceoPausedUntil);
        ceoPausedUntil = block.timestamp + duration;
        emit EventLib.PurchasesPaused(msg.sender, ceoPausedUntil, false);
    }

    /// @notice An eligible Endorser votes to pause the purchases for MAX_PAUSE, without the E-CEO. The first vote opens a
    ///         pause vote that runs for ENDORSER_PERIOD; it passes like a filing. Not until PAUSE_COOLDOWN after the last
    ///         pause by the Endorsers ended. The two sides' cooldowns are separate, so a short pause by the E-CEO cannot
    ///         keep the Endorsers from pausing.
    function voteToPause() external {
        if (pauseVote == 0 || block.timestamp >= pauseVoteEndsAt) {
            _requireCooldownOver(endorserPausedUntil);
            pauseVote = nextNumber++;
            pauseVoteEndsAt = block.timestamp + ENDORSER_PERIOD;
            emit EventLib.PauseVoteOpened(pauseVote, msg.sender, pauseVoteEndsAt);
        }
        (bool passes, uint256 votes) = _endorse(pauseVote);
        emit EventLib.PauseVoted(pauseVote, msg.sender, votes);
        if (passes) {
            pauseVote = 0;
            pauseVoteEndsAt = 0;
            endorserPausedUntil = block.timestamp + MAX_PAUSE;
            emit EventLib.PurchasesPaused(msg.sender, endorserPausedUntil, true);
        }
    }

    function _requireCooldownOver(uint256 lastEnd) private view {
        if (lastEnd != 0 && block.timestamp < lastEnd + PAUSE_COOLDOWN) revert Errors.PauseCooldown();
    }

    // --- Limits ---

    /// @notice The E-CEO proposes a new value for a limit, within its fixed range (not during a handover). Nothing changes
    ///         until the Endorsers approve it. It replaces an open proposal for the same limit, with fresh votes.
    /// @param limit MaxPurchase, Interval or Premium.
    /// @param value Whole dollars for MaxPurchase, seconds for Interval, basis points for Premium.
    function proposeLimit(Limit limit, uint256 value) external returns (uint256 number) {
        _onlyCeoNoHandover();
        (uint256 lowest, uint256 highest) = limit == Limit.MaxPurchase
            ? (MAX_PURCHASE_LOWEST_USD, MAX_PURCHASE_HIGHEST_USD)
            : limit == Limit.Interval ? (INTERVAL_LOWEST, INTERVAL_HIGHEST) : (PREMIUM_LOWEST_BPS, PREMIUM_HIGHEST_BPS);
        if (value < lowest || value > highest) revert Errors.LimitOutOfRange();
        number = nextNumber++;
        latestLimitProposal[limit] = number;
        uint256 deadline = block.timestamp + ENDORSER_PERIOD;
        limitProposals[number] = LimitProposal(limit, value, governance.ceoTerm(), uint64(deadline), false);
        emit EventLib.LimitProposed(number, uint8(limit), value, deadline);
    }

    /// @notice An eligible Endorser approves an open limit proposal. The limit changes with the vote that passes it. Not
    ///         during a handover.
    function voteOnLimit(uint256 number) external {
        if (governance.electedCeo() != address(0)) revert Errors.CeoHandoverFreeze();
        if (!limitProposalOpen(number)) revert Errors.LimitProposalNotOpen();
        (bool passes, uint256 votes) = _endorse(number);
        emit EventLib.LimitVoted(number, msg.sender, votes);
        if (!passes) return;
        LimitProposal storage lp = limitProposals[number];
        lp.done = true;
        if (lp.limit == Limit.MaxPurchase) maxPurchase = lp.value * _dollar;
        else if (lp.limit == Limit.Interval) purchaseInterval = lp.value;
        else maxPremiumBps = lp.value;
        emit EventLib.LimitChanged(number, uint8(lp.limit), lp.value);
    }

    /// @notice Whether limit proposal `number` can still pass: the latest for its limit, not carried out, within
    ///         ENDORSER_PERIOD, and the E-CEO that made it is still in office.
    function limitProposalOpen(uint256 number) public view returns (bool) {
        LimitProposal storage lp = limitProposals[number];
        return !lp.done && block.timestamp < lp.deadline && latestLimitProposal[lp.limit] == number
            && governance.currentCeo() != address(0) && governance.ceoTerm() == lp.term;
    }

    // --- Views ---

    /// @notice A filing, its present status and the deadline of its present step (0: none). While no E-CEO can act, the
    ///         deadline of an Endorsed filing keeps moving. All fields are zero for a number that is not a filing.
    function getFiling(uint256 number)
        external
        view
        returns (Filing memory filing, FilingStatus status, uint256 deadline)
    {
        filing = _filings[number];
        (status, deadline) = _present(_filings[number]);
    }

    /// @notice What a funding request raised (USD, 6 decimals; 0 unless Executed) and what came back. See RequestTotals.
    function requestReport(uint256 requestId) external view returns (uint256 funded, RequestTotals memory totals) {
        if (fundingManager.fundingStatus(requestId) == uint8(ProposalLib.ProposalStatus.Executed)) {
            funded = fundingManager.raisedAmount(requestId);
        }
        totals = _totals[requestId];
    }

    /// @notice The next purchase as things stand now, or why none can run. Fields after the reason are 0 as far as they were
    ///         not reached.
    /// @return blocked None when `buyBack` would buy now.
    /// @return movesGuard True when `buyBack` would move the jump guard's price. With PriceJump it is then worth calling
    ///         although it buys nothing: it brings the next purchase closer. For any other reason the call reverts.
    /// @return number Filing whose money is next.
    /// @return size Stablecoin it would spend.
    /// @return refPrice Reference price, 18 decimals.
    /// @return expectedInv INV it would buy and burn.
    /// @return minInv Least INV it accepts.
    function purchaseStatus()
        external
        view
        returns (
            Blocked blocked,
            bool movesGuard,
            uint256 number,
            uint256 size,
            uint256 refPrice,
            uint256 expectedInv,
            uint256 minInv
        )
    {
        Plan memory p = _plan();
        return (p.blocked, p.newGuardPrice != 0, p.number, p.size, p.refPrice, p.expectedInv, p.minInv);
    }

    /// @notice Earliest time of the next purchase by the clock and the pauses; a time in the past means now. Whether one can
    ///         run then also depends on the money, the price and the pool (`purchaseStatus`).
    function nextPurchaseAt() external view returns (uint256 at) {
        if (lastPurchaseAt != 0) at = lastPurchaseAt + purchaseInterval;
        uint256 paused = pausedUntil();
        if (paused > at) at = paused;
    }

    /// @notice End of the present pause; a time in the past means that purchases are not paused.
    function pausedUntil() public view returns (uint256) {
        return ceoPausedUntil > endorserPausedUntil ? ceoPausedUntil : endorserPausedUntil;
    }

    /// @notice Highest reference price (18 decimals) at which the jump guard lets a purchase run now.
    function guardPriceLimit() public view returns (uint256) {
        uint256 age = block.timestamp - guardPriceAt;
        if (age > GUARD_MAX_AGE) age = GUARD_MAX_AGE;
        return (guardPrice * (BPS + GUARD_STEP_BPS + (GUARD_STEP_BPS * age) / 1 days)) / BPS;
    }
}
