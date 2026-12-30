//WhitelistManager.sol
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./interfaces/IInvtronDao.sol";
import "./interfaces/IGovernanceManager.sol";
import "./interfaces/IWhitelistManager.sol";
import "./libraries/Errors.sol";

/// @title WhitelistManager
/// @notice On-chain record of off-chain identity verification.
/// @dev Holds no personal data. Each wallet has only: the roles it is verified for, an expiry,
///      the verifier that recorded it, and a salted commitment to the off-chain record:
///        commitment = keccak256(abi.encode(keccak256(canonicalRecord), salt))   // salt: 32 random bytes
///      The record and salt stay off-chain. Deleting both leaves the commitment pointing to no one.
///      Never record an unsalted hash of a name or ID number.
///
///      Verifier epochs: each verifier has an epoch that rises when the verifier is removed. A record made
///      by a verifier keeps the epoch of that time and counts only while the epoch is unchanged, so
///      removing a verifier ends the records it made (a re-appointed verifier does not revive them).
///      A record made directly by the E-CEO (a caller that is not a verifier) carries the sentinel epoch
///      and does not depend on any verifier; it ends only at its expiry or when it is revoked or replaced.
///      Appointment validity (isVerifier) and record validity (isVerified) are separate concepts.
///
///      The sitting E-CEO cannot by itself end another wallet's live E-CEO-role record at once (it could choose who
///      may stand against it): its revocation takes effect after REVOCATION_DELAY, in which a majority of eligible
///      Endorsers can cancel it; it cannot overwrite the record with one without the role or with an earlier expiry;
///      and its dismissal of the recording verifier leaves the E-CEO role (only that role) of the record standing.
interface IFundingCount {
    function nextFundingRequestId() external view returns (uint256);
}

contract WhitelistManager is IWhitelistManager {
    uint8 public constant ROLE_FOUNDER = IdentityRoles.FOUNDER;
    uint8 public constant ROLE_ENDORSER = IdentityRoles.ENDORSER;
    uint8 public constant ROLE_CEO = IdentityRoles.CEO;

    struct Verification {
        uint8 roles;         // bitmask of ROLE_*
        uint64 expiresAt;    // verification must be renewed after this
        address verifier;    // who recorded it
        bytes32 commitment;  // salted fingerprint of the off-chain record
        uint32 verifierEpoch; // verifier's epoch at recording time; CEO_RECORD for E-CEO records
    }

    /// @notice Latest a verification may expire, counted from the recording time.
    uint256 public constant MAX_VERIFICATION_PERIOD = 730 days;
    uint32 internal constant CEO_RECORD = type(uint32).max;
    /// @notice Time before the E-CEO's revocation of another wallet's live E-CEO-role record takes effect.
    uint256 public constant REVOCATION_DELAY = 72 hours;

    /// @notice Rises by one each time the verifier is removed.
    mapping(address => uint32) public verifierEpoch;

    address public dao;
    /// @notice The DAO's GovernanceManager, read at setDao: who is E-CEO, the term and the handover state.
    IGovernanceManager public governance;

    mapping(address => Verification) internal _verifications;
    /// @dev When the E-CEO's delayed revocation of a wallet's record takes effect; 0 when none was made.
    mapping(address => uint256) private _revocationAt;
    /// @dev `ceoTerm + 1` of the last term in which the Endorsers cancelled a revocation of the wallet's record.
    mapping(address => uint256) private _revocationBlocked;
    /// @dev The verifier's epoch after the Endorsers last dismissed it: older records lose the E-CEO role too.
    mapping(address => uint32) private _endorserDismissalEpoch;
    mapping(address => bool) internal _verifier;     // set by the E-CEO; by the Endorsers while the seat is empty
    mapping(address => bool) internal _logger;       // set by the E-CEO
    /// @notice E-CEO term (GovernanceManager ceoTerm) in which each verifier / access logger was appointed.
    mapping(address => uint256) public verifierTerm;
    mapping(address => uint256) public loggerTerm;
    /// @notice Hash of a candidate's opt-in public profile served by the platform (zero = none).
    mapping(address => bytes32) public profileHash;
    /// @notice Merkle root of a funding request's data-room access log. Anchored once.
    mapping(uint256 => bytes32) public accessLogRoot;

    event VerifierSet(address indexed who, bool allowed);
    event AccessLoggerSet(address indexed who, bool allowed);
    event VerificationRecorded(
        address indexed wallet,
        uint8 roles,
        uint64 expiresAt,
        bytes32 commitment,
        address indexed verifier
    );
    event VerificationRevoked(address indexed wallet, address indexed by);
    /// @notice The E-CEO's revocation of an E-CEO-role record; the record ends at `effectiveAt` unless cancelled.
    event VerificationRevocationScheduled(address indexed wallet, address indexed by, uint256 effectiveAt);
    event VerificationRevocationCancelled(address indexed wallet); // by the Endorsers
    event ProfileSet(address indexed wallet, bytes32 profileHash); // zero = cleared
    event AccessLogAnchored(uint256 indexed requestId, bytes32 logRoot);

    /// @notice Address that deployed this contract; the only one allowed to call setDao.
    address public immutable deployer;

    event DaoSet(address indexed dao);

    constructor() {
        deployer = msg.sender;
    }

    /// @notice One-time wiring of the DAO address. Deployer only.
    function setDao(address _dao) external {
        if (msg.sender != deployer) revert Errors.OnlyDeployer();
        if (dao != address(0)) revert Errors.DaoAlreadySet();
        if (_dao == address(0)) revert Errors.DaoAddressZero();
        dao = _dao;
        governance = IGovernanceManager(IInvtronDao(_dao).governance());
        emit DaoSet(_dao);
    }

    // --- Access control ---

    function _isCeo(address who) internal view returns (bool) {
        return who == governance.currentCeo();
    }

    function _onlyCeo() internal view {
        if (!_isCeo(msg.sender)) revert Errors.OnlyCeo();
    }

    /// @dev Appointments are an E-CEO power that is frozen while a successor is Elected.
    function _onlyCeoNoHandover() internal view {
        _onlyCeo();
        if (governance.electedCeo() != address(0)) revert Errors.CeoHandoverFreeze();
    }

    /// @notice True while `who` is an appointed verifier from the current E-CEO term (older appointments lapse).
    function isVerifier(address who) public view returns (bool) {
        return _verifier[who] && verifierTerm[who] == governance.ceoTerm();
    }

    /// @notice True while `who` is an appointed access logger from the current E-CEO term.
    function isAccessLogger(address who) public view returns (bool) {
        return _logger[who] && loggerTerm[who] == governance.ceoTerm();
    }

    function _onlyCeoOrVerifier() internal view {
        if (!isVerifier(msg.sender) && !_isCeo(msg.sender)) revert Errors.OnlyVerifier();
    }

    // --- E-CEO administration ---

    /// @notice Appoint or dismiss a verifier. E-CEO only, frozen while a successor is Elected. A dismissal ends the
    ///         records the verifier made, but other wallets keep the E-CEO role they had from it (each such record can
    ///         then be revoked with the delay of revokeVerification).
    function setVerifier(address who, bool allowed) external {
        _onlyCeoNoHandover();
        _setVerifier(who, allowed);
    }

    /// @notice The Endorsers' appointment or dismissal of a verifier while the E-CEO seat is empty, with the effect of
    ///         setVerifier, except that a dismissal ends the verifier's records entirely, the E-CEO role included,
    ///         also when the E-CEO had dismissed it before. GovernanceManager only, which holds the vote.
    function setVerifierInVacancy(address who, bool allowed) external {
        if (msg.sender != address(governance)) revert Errors.OnlyGovernance();
        if (governance.currentCeo() != address(0)) revert Errors.CeoSeatNotEmpty();
        _setVerifier(who, allowed);
        if (!allowed) _endorserDismissalEpoch[who] = verifierEpoch[who];
    }

    function _setVerifier(address who, bool allowed) private {
        if (who == address(0)) revert Errors.InvalidAddress();
        if (!allowed && _verifier[who]) verifierEpoch[who]++;
        _verifier[who] = allowed;
        verifierTerm[who] = governance.ceoTerm();
        emit VerifierSet(who, allowed);
    }

    function setAccessLogger(address who, bool allowed) external {
        _onlyCeoNoHandover();
        if (who == address(0)) revert Errors.InvalidAddress();
        _logger[who] = allowed;
        loggerTerm[who] = governance.ceoTerm();
        emit AccessLoggerSet(who, allowed);
    }

    // --- Verification ---

    /// @notice Record (or renew) a wallet's verification. Expiry is at most 2 years ahead.
    /// @dev An existing valid record can be overwritten only by the verifier that recorded it or by the E-CEO. The
    ///      E-CEO cannot overwrite another wallet's live E-CEO-role record with one without that role or with an earlier
    ///      expiry (CeoRecordProtected). A pending revocation stays on a renewed record that keeps the role.
    function recordVerification(
        address wallet,
        uint8 roles,
        uint64 expiresAt,
        bytes32 commitment
    ) external {
        _onlyCeoOrVerifier();
        if (wallet == address(0)) revert Errors.InvalidAddress();
        if (roles == 0 || roles & ~IdentityRoles.ALL != 0) revert Errors.InvalidRoles();
        if (expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_VERIFICATION_PERIOD) {
            revert Errors.InvalidExpiry();
        }
        if (commitment == bytes32(0)) revert Errors.ZeroHash();
        _onlyRecorderOrCeo(wallet);
        if (
            _isProtected(wallet) &&
            (roles & ROLE_CEO == 0 || expiresAt < _verifications[wallet].expiresAt)
        ) revert Errors.CeoRecordProtected();
        // A revocation belongs to the record it was made against, and only to the E-CEO role.
        if (_liveRoles(wallet) == 0 || roles & ROLE_CEO == 0) delete _revocationAt[wallet];
        _verifications[wallet] = Verification({
            roles: roles,
            expiresAt: expiresAt,
            verifier: msg.sender,
            commitment: commitment,
            verifierEpoch: isVerifier(msg.sender) ? verifierEpoch[msg.sender] : CEO_RECORD
        });
        emit VerificationRecorded(wallet, roles, expiresAt, commitment, msg.sender);
    }

    /// @notice Remove a wallet's verification and its public profile hash.
    /// @dev Blocks new funding requests, Endorser candidacies and E-CEO applications.
    ///      Roles the wallet already holds are not affected.
    ///      When the E-CEO calls it on another wallet's live E-CEO-role record (also one it made itself), nothing is
    ///      removed yet: the record stops counting after REVOCATION_DELAY unless the Endorsers cancel that
    ///      (GovernanceManager.voteToCancelRevocation), after which the E-CEO cannot do it again in the same term.
    ///      Until then the wallet is verified as before. Once it has lapsed, calling this again deletes the record.
    function revokeVerification(address wallet) external {
        _onlyCeoOrVerifier();
        if (_verifications[wallet].roles == 0) revert Errors.NotVerified();
        _onlyRecorderOrCeo(wallet);
        if (_isProtected(wallet)) {
            _scheduleRevocation(wallet);
            return;
        }
        delete _revocationAt[wallet];
        delete _verifications[wallet];
        emit VerificationRevoked(wallet, msg.sender);
        if (profileHash[wallet] != bytes32(0)) {
            delete profileHash[wallet];
            emit ProfileSet(wallet, bytes32(0));
        }
    }

    /// @notice When the E-CEO's pending revocation of `wallet`'s record takes effect; 0 when none is pending.
    function pendingRevocation(address wallet) public view returns (uint256) {
        uint256 at = _revocationAt[wallet];
        return block.timestamp < at && _liveRoles(wallet) != 0 ? at : 0;
    }

    /// @notice Drop the pending revocation of `wallet`'s record and bar another one for the rest of the E-CEO term.
    ///         GovernanceManager only, which holds the Endorser vote and checks that one is pending.
    function cancelRevocation(address wallet) external {
        if (msg.sender != address(governance)) revert Errors.OnlyGovernance();
        delete _revocationAt[wallet];
        _revocationBlocked[wallet] = governance.ceoTerm() + 1;
        emit VerificationRevocationCancelled(wallet);
    }

    function _scheduleRevocation(address wallet) private {
        if (_revocationBlocked[wallet] == governance.ceoTerm() + 1) revert Errors.RevocationBlocked();
        if (_revocationAt[wallet] != 0) revert Errors.RevocationAlreadyPending();
        uint256 at = block.timestamp + REVOCATION_DELAY;
        _revocationAt[wallet] = at;
        emit VerificationRevocationScheduled(wallet, msg.sender, at);
    }

    /// @dev True when the caller is the E-CEO and `wallet` is another wallet with a live E-CEO-role record.
    function _isProtected(address wallet) private view returns (bool) {
        return wallet != msg.sender && _isCeo(msg.sender) && _liveRoles(wallet) & ROLE_CEO != 0;
    }

    /// @dev A record that no longer counts (expired, revoked, or its verifier was removed) may be replaced or deleted by any verifier.
    function _onlyRecorderOrCeo(address wallet) internal view {
        Verification storage v = _verifications[wallet];
        if (v.verifier == msg.sender || _liveRoles(wallet) == 0) return;
        if (!_isCeo(msg.sender)) revert Errors.OnlyRecorder();
    }

    /// @dev The role bits of `wallet`'s record that count now.
    function _liveRoles(address wallet) private view returns (uint8) {
        Verification storage v = _verifications[wallet];
        if (block.timestamp >= v.expiresAt) return 0;
        uint256 revokedAt = _revocationAt[wallet];
        if (revokedAt != 0 && block.timestamp >= revokedAt) return 0;
        uint32 epoch = v.verifierEpoch;
        if (epoch == CEO_RECORD || epoch == verifierEpoch[v.verifier]) return v.roles;
        // The verifier was dismissed: by the E-CEO alone, the E-CEO role stays.
        return epoch >= _endorserDismissalEpoch[v.verifier] ? v.roles & ROLE_CEO : 0;
    }

    function isVerified(address wallet, uint8 role) public view returns (bool) {
        return _liveRoles(wallet) & role != 0;
    }

    /// @notice Expiry of `wallet`'s verification if it is live and holds any bit of `role`; 0 otherwise.
    /// @dev A pending revocation does not shorten it.
    function verificationExpiry(address wallet, uint8 role) external view returns (uint256) {
        return isVerified(wallet, role) ? _verifications[wallet].expiresAt : 0;
    }

    function getVerification(address wallet) external view returns (Verification memory) {
        return _verifications[wallet];
    }

    // --- Public candidate profiles (opt-in) ---

    /// @notice Publish the hash of your platform-served profile. Endorser or E-CEO verification required.
    function setProfile(bytes32 hash) external {
        if (!isVerified(msg.sender, ROLE_ENDORSER | ROLE_CEO)) revert Errors.NotCandidate();
        if (hash == bytes32(0)) revert Errors.ZeroHash();
        profileHash[msg.sender] = hash;
        emit ProfileSet(msg.sender, hash);
    }

    function clearProfile() external {
        delete profileHash[msg.sender];
        emit ProfileSet(msg.sender, bytes32(0));
    }

    // --- Data-room access log ---

    /// @notice Anchor the Merkle root of a request's data-room access log. Once per request.
    function anchorAccessLog(uint256 requestId, bytes32 logRoot) external {
        if (!isAccessLogger(msg.sender)) revert Errors.OnlyAccessLogger();
        if (logRoot == bytes32(0)) revert Errors.ZeroHash();
        if (requestId >= IFundingCount(IInvtronDao(dao).fundingManager()).nextFundingRequestId()) {
            revert Errors.InvalidFundingId();
        }
        if (accessLogRoot[requestId] != bytes32(0)) revert Errors.AccessLogAlreadyAnchored();
        accessLogRoot[requestId] = logRoot;
        emit AccessLogAnchored(requestId, logRoot);
    }
}
