//libraries/EventLib.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library EventLib {
    event CeoApplicationCreated(uint256 id, address applicant);
    event FundingRequestCreated(
        uint256 id,
        address proposer,
        string projectName,
        uint256 softCapAmount,
        uint256 hardCapAmount
    );
    event BuybackBurned(uint256 indexed requestId, address indexed burner, uint256 amount);
    // BuybackManager. `number` is the filing, limit proposal or pause vote; stablecoin amounts are in its own units.
    event PaymentFiled(uint256 indexed number, uint256 indexed requestId, address indexed filer, bool byCeo, uint256 amount, bool last, bytes32 evidenceHash);
    event FilingVoted(uint256 indexed number, uint256 indexed requestId, address indexed endorser, uint256 votes);
    event FilingEndorsed(uint256 indexed number, uint256 indexed requestId, uint256 votes);
    /// @dev `payBy` is 0 for a last filing with the amount zero: there is nothing to pay.
    event FilingConfirmed(uint256 indexed number, uint256 indexed requestId, uint256 payBy);
    event FilingRejected(uint256 indexed number, uint256 indexed requestId, bytes32 reason);
    event FilingExpired(uint256 indexed number, uint256 indexed requestId);
    event FilingPaid(uint256 indexed number, uint256 indexed requestId, address indexed payer, uint256 amount, bool last);
    /// @dev The request's last filing was paid, or confirmed with the amount zero. `paidIn` is all it paid back so far.
    event RequestClosed(uint256 indexed requestId, uint256 indexed number, uint256 paidIn);
    event BuybackPurchase(uint256 indexed number, uint256 indexed requestId, uint256 stablecoinSpent, uint256 invBurned, uint256 refPrice, uint256 moneyLeft);
    event GuardPriceMoved(uint256 newPrice, uint256 refPrice);
    /// @dev `by` is the E-CEO, or the Endorser whose vote passed the pause (`byEndorsers`).
    event PurchasesPaused(address indexed by, uint256 until, bool byEndorsers);
    event PauseVoteOpened(uint256 indexed number, address indexed endorser, uint256 deadline);
    event PauseVoted(uint256 indexed number, address indexed endorser, uint256 votes);
    /// @dev `limit`: 0 largest purchase (whole dollars), 1 interval (seconds), 2 premium (basis points).
    event LimitProposed(uint256 indexed number, uint8 indexed limit, uint256 value, uint256 deadline);
    event LimitVoted(uint256 indexed number, address indexed endorser, uint256 votes);
    event LimitChanged(uint256 indexed number, uint8 indexed limit, uint256 value);
    /// @dev An application or request fee: `toTreasury` was sent to `treasury`, `burned` was burned.
    event FeePaid(address indexed payer, address indexed treasury, uint256 toTreasury, uint256 burned);
    event Voted(uint256 id, address voter, bool inFavor, uint256 votingPower);
    event ProposalStatusUpdated(uint256 id, uint8 status);
    event Exchanged(uint256 indexed requestId, address indexed user, uint256 invUsdAmount, uint256 invAmount);
    event TreasuryOwnerSet(address indexed previousOwner, address indexed newOwner);
    /// @dev GovernanceManager: an Endorser named at deployment took its seat in setDao, with its INV bar.
    event InitialEndorserSeated(address indexed endorser, uint256 barInv);
    event EndorserRenounced(address indexed endorser, bool wasActive);
    event ConversionFee(uint256 indexed requestId, address indexed treasury, uint256 feeAmount);
    event RewardClaimed(address indexed voter, uint256 amount);
    /// @dev A request's daily limit (INV-USD): set at execution, lowered by the brake or restored.
    event DailyLimitSet(uint256 indexed requestId, uint256 newLimit);
    /// @dev The E-CEO set the limit, in percent of the funded amount, for requests submitted from now on.
    event DailyLimitPercentSet(uint256 percent);
    /// @dev GovernanceManager: the E-CEO of `term` asked to lower (`braked`) or restore a request's limit.
    event ExchangeBrakeOpened(uint256 indexed requestId, bool braked, uint256 term);
    /// @dev GovernanceManager: an Endorser approved that; `votes` counts now.
    event ExchangeBrakeVoted(uint256 indexed requestId, address indexed endorser, bool braked, uint256 votes);
    event FundingRequestApproved(uint256 indexed id);
    event FundingRequestRejected(uint256 indexed id, bytes32 reason);
    /// @dev Anti-sniping: a late result-flipping ballot pushed the funding deadline out.
    event FundingDeadlineExtended(uint256 indexed id, uint256 newDeadline);
    /// @dev Anti-sniping: a late result-flipping ballot pushed the E-CEO election's deadline out.
    event CeoDeadlineExtended(uint256 indexed id, uint256 newDeadline);
    event TotalUnswappedUpdated(uint256 previousAmount, uint256 newAmount);
    /// @dev The election of the successor was voided: it was no longer verified at activation, or the Endorsers voted
    ///      so (then ElectedCeoVoidedByEndorsers is emitted with it).
    event ElectedCeoVoided(address indexed ceo);
    event ElectedCeoVoidVoted(address indexed ceo, address indexed endorser, uint256 epoch, uint256 votes);
    event ElectedCeoVoidVoteWithdrawn(address indexed ceo, address indexed endorser, uint256 epoch, uint256 votes);
    event ElectedCeoVoidedByEndorsers(address indexed ceo, uint256 epoch, uint256 votes);
    event VacancyVerifierVoted(address indexed who, address indexed endorser, bool allowed, uint256 term, uint256 votes);
    event RevocationCancelVoted(address indexed wallet, address indexed endorser, uint256 effectiveAt, uint256 votes);
    event CeoRemovalVoted(address indexed ceo, address indexed endorser, uint256 term, uint256 votes);
    event CeoRemovalVoteWithdrawn(address indexed ceo, address indexed endorser, uint256 term, uint256 votes);
    event CeoRemoved(address indexed ceo, uint256 term, uint256 votes);
    event CeoChanged(address indexed previousCeo, address indexed newCeo);
    event VotingDelegateRevoked(address indexed holder, address indexed previousDelegate);
    /// @dev Emitted once per wallet at deployment; the non-voting list never changes afterwards.
    event NonVotingWalletListed(address indexed wallet);
    event PriceFeedProposed(address indexed newFeed, int256 newPrice, bool emergency, uint256 readyAt);
    event PriceFeedProposalCancelled(address indexed feed, uint256 cancelVotes);
    /// @dev GovernanceManager: an Endorser voted to propose `newFeed`; `votes` counts now.
    event FeedProposalVoted(address indexed newFeed, address indexed endorser, uint256 votes);
    event PriceFeedActivated(address indexed oldFeed, address indexed newFeed, int256 newPrice);
    /// @dev The activation window passed; the proposal was cleared.
    event PriceFeedProposalLapsed(address indexed feed);
    /// @dev A normal proposal no longer passed the normal check at activation; `newPrice` is the proposed feed's.
    event PriceFeedProposalDropped(address indexed feed, int256 newPrice);
}
