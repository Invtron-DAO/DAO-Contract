//libraries/Errors.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library Errors {
    /// @dev An Endorser (or candidate) is not verified for the Endorser role or holds less than the required INV.
    error EndorserNotEligible();
    // InvUsdToken
    error OnlyDao();
    error InvalidExchangeRecipient();
    error DaoAlreadySet();
    error OnlyDeployer();
    error DaoAddressZero();
    error OnlyCeo();
    error OnlyEndorser();
    error OnlyFundingManager();
    error OnlyBuybackWallet();
    /// @dev setDao on a DAO that names another BuybackManager.
    error BuybackMismatch();
    error OnlyGovernance();
    /// @dev setDao on a DAO that names another GovernanceManager.
    error GovernanceMismatch();
    error TooManyInitialEndorsers();
    error ZeroAddress();
    error DuplicateEndorser();
    error TreasuryOwnerZero();
    error InvalidFeedAddress();
    error NoPendingFeed();
    error FeedDelayNotElapsed();
    error FeedProposalCooldown();
    /// @dev Another feed proposal is stored; a lapsed one is cleared by activatePriceFeed.
    error FeedProposalPending();
    /// @dev The Endorsers may propose a feed only while the E-CEO seat is empty or the current feed cannot be read.
    error FeedRecoveryNotAllowed();
    error ElectedCeoPending();
    error CeoRecordEndsTooSoon();
    error CeoApplicationExists();
    error InsufficientInvBalance();
    error AlreadyRegistered();
    error CandidateNotRegistered();
    error NoVotingPower();
    /// @dev The wallet is on the non-voting list fixed at deployment.
    error NonVotingWallet();
    /// @dev The non-voting list is too long or holds a zero or repeated address.
    error InvalidNonVotingList();
    error SignatureExpired();
    error InvalidNonce();
    error CandidateAlreadyActive();
    error NotEnoughVotes();
    /// @dev The board already got its allowed number of new members in the rolling window, or an E-CEO was removed and
    ///      the pause that follows is still running.
    error NewEndorserLimit();
    /// @dev The daily limit named in a funding request is not the DAO's present setting.
    error DailyLimitChanged();
    /// @dev The feed is dead and the last accepted price is too old to fix a seat bar from.
    error SeatPriceTooOld();
    error CeoProposalNotPending();
    /// @dev Another application is in its holder vote; it must be finalised first.
    error ElectionNotFinalized();
    error EndorserAlreadyVoted();
    error NoRemovalVote();
    error RemovalNotReached();
    error VoidNotReached();
    /// @dev The elected successor's activation delay has passed; it can no longer be voided.
    error ActivationDelayOver();
    error FundingProposalNotPending();
    error CeoProposalNotActive();
    error CeoVotingEnded();
    error SelfVoting();
    error CeoUserAlreadyVoted();
    error FundingProposalNotActiveUser();
    error FundingVotingEnded();
    error FundingUserAlreadyVoted();
    error CeoProposalNotActiveFinalization();
    error CeoVotingActive();
    error NoElectedCeo();
    error ActivationNotReached();
    error FundingProposalNotActive();
    error FundingVotingActive();
    error FundingProposalFailed();
    error FundingProposalPassed();
    error ReleaseWindowClosed();
    error FundingRequestAlreadyApproved();
    error FundingProposalNotActiveExecution();
    error FundingRequestNotApproved();
    error ProposalNotFinalized();
    error AddressDidNotVote();
    error RewardAlreadyClaimed();
    error VoteMismatch();
    error FundingRequestNotExecuted();
    error OnlyProposer();
    error ExchangeDisabled();
    error AmountExceedsRemaining();
    error ExceedsDailyLimit();
    /// @dev The request is already braked (or not braked) as asked, or the sitting E-CEO has not asked for this change.
    error ExchangeBrakeNotOpen();
    error OracleStale();
    error TwapCoverageTooLow();
    error OraclePriceInvalid();
    error OracleDecimalsTooLarge();
    error TokensLocked();
    error FeeNeedsUnlockedTokens();
    /// @dev The caller backed a candidate that took a seat: its Endorser vote cannot change until the lock ends.
    error SupportLocked();
    error SupportLockActive();
    error InvalidFundingId();
    error InvalidCeoApplicationId();
    error InvalidTokenHolder();
    error NotAuthorizedDelegate();
    error PriceOutOfBounds();
    error CeoSuccessorNotReady();
    error CeoSelfRevokeDenied();
    error UnswappedAmountExceedsTotal();
    error SupplyExceedsTotal();
    error NewOwnerZero();
    error InvalidFundingCaps();
    error InvalidValuation();
    /// @dev The DAO's share, raised / valuation, would be below the smallest at the soft cap or above the largest at the
    ///      hard cap.
    error DaoShareOutOfRange();
    // Delegation restrictions
    error CeoCannotDelegateToOthers();
    error EndorserCannotDelegateToOthers();
    // Identity verification
    error NotVerified();
    error InvalidAddress();
    error InvalidRoles();
    error InvalidExpiry();
    error ZeroHash();
    error OnlyVerifier();
    error OnlyRecorder();
    error OnlyAccessLogger();
    error NotCandidate();
    error AccessLogAlreadyAnchored();
    // Funding outcome
    error InvalidMinForVoters();
    error InvalidSettings();
    error InvalidPercent();
    error SoftCapTooLow();
    error PriceBelowMinimum();
    error AgreementHashRequired();
    error ZeroAmount();
    error InflationCapReached();
    error CeoHandoverFreeze();
    error NoCeo();
    error CeoSeatNotEmpty();
    // Revocation of E-CEO-role records
    error CeoRecordProtected();
    error RevocationAlreadyPending();
    error RevocationBlocked();
    error NoPendingRevocation();
    // BuybackManager
    error OnlySelf();
    error NotEnoughGas();
    error OnlyStartupOrCeo();
    /// @dev No filing or proposal has this number.
    error InvalidFiling();
    /// @dev The startup, or the E-CEO, already has an open filing for this request.
    error FilingOpen();
    /// @dev More than MAX_FILINGS_PER_CALL.
    error TooManyFilings();
    error FilingNotPending();
    error FilingNotEndorsed();
    error FilingNotLapsed();
    error FilingNotPayable();
    /// @dev Not the approved amount, or less of it arrived.
    error WrongPaymentAmount();
    error LimitOutOfRange();
    /// @dev Unknown, carried out, replaced or expired, or the term or seat of the E-CEO that made it has ended.
    error LimitProposalNotOpen();
    error InvalidPause();
    error PauseCooldown();
}
