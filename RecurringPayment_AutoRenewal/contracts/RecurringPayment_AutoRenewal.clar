;; Recurring Payment with Auto-Renewal Smart Contract
;; Allows users to set up subscription-style recurring payments

;; Constants
(define-constant contract-owner tx-sender)
(define-constant err-owner-only (err u100))
(define-constant err-not-authorized (err u101))
(define-constant err-insufficient-balance (err u102))
(define-constant err-invalid-amount (err u103))
(define-constant err-subscription-not-found (err u104))
(define-constant err-subscription-exists (err u105))
(define-constant err-subscription-inactive (err u106))
(define-constant err-payment-not-due (err u107))
(define-constant err-invalid-interval (err u108))
(define-constant err-cannot-cancel (err u109))

;; Payment intervals in blocks (approximations)
(define-constant interval-daily u144)      ;; ~24 hours (10 min blocks)
(define-constant interval-weekly u1008)    ;; ~7 days
(define-constant interval-monthly u4320)   ;; ~30 days
(define-constant interval-yearly u52560)   ;; ~365 days

;; Data Variables
(define-data-var subscription-nonce uint u0)

;; Data Maps
(define-map subscriptions 
    {subscriber: principal, subscription-id: uint}
    {
        recipient: principal,
        amount: uint,
        interval-blocks: uint,
        last-payment-block: uint,
        next-payment-block: uint,
        total-payments-made: uint,
        active: bool,
        auto-renew: bool,
        max-payments: (optional uint)
    }
)

(define-map subscription-ids principal (list 100 uint))

(define-map authorized-pullers principal bool)

;; Private Functions

;; Calculate next payment block
(define-private (calculate-next-payment (current-block uint) (interval uint))
    (+ current-block interval)
)

;; Read-Only Functions

(define-read-only (get-subscription (subscriber principal) (subscription-id uint))
    (map-get? subscriptions {subscriber: subscriber, subscription-id: subscription-id})
)

(define-read-only (get-user-subscriptions (user principal))
    (default-to (list) (map-get? subscription-ids user))
)

(define-read-only (is-payment-due (subscriber principal) (subscription-id uint))
    (match (map-get? subscriptions {subscriber: subscriber, subscription-id: subscription-id})
        subscription-data 
            (and 
                (get active subscription-data)
                (<= (get next-payment-block subscription-data) stacks-block-height)
            )
        false
    )
)

(define-read-only (get-next-payment-block (subscriber principal) (subscription-id uint))
    (match (map-get? subscriptions {subscriber: subscriber, subscription-id: subscription-id})
        subscription-data (ok (get next-payment-block subscription-data))
        err-subscription-not-found
    )
)

(define-read-only (is-authorized-puller (puller principal))
    (default-to false (map-get? authorized-pullers puller))
)

;; Public Functions

;; Create a new recurring payment subscription
(define-public (create-subscription 
    (recipient principal)
    (amount uint)
    (interval-blocks uint)
    (auto-renew bool)
    (max-payments (optional uint))
)
    (let (
        (subscription-id (var-get subscription-nonce))
        (current-block stacks-block-height)
        (next-payment (calculate-next-payment current-block interval-blocks))
        (current-user-subs (default-to (list) (map-get? subscription-ids tx-sender)))
    )
        (begin
            (asserts! (> amount u0) err-invalid-amount)
            (asserts! (>= interval-blocks interval-daily) err-invalid-interval)
            
            ;; Create subscription
            (map-set subscriptions 
                {subscriber: tx-sender, subscription-id: subscription-id}
                {
                    recipient: recipient,
                    amount: amount,
                    interval-blocks: interval-blocks,
                    last-payment-block: current-block,
                    next-payment-block: next-payment,
                    total-payments-made: u0,
                    active: true,
                    auto-renew: auto-renew,
                    max-payments: max-payments
                }
            )
            
            ;; Add to user's subscription list
            (map-set subscription-ids tx-sender 
                (unwrap-panic (as-max-len? (append current-user-subs subscription-id) u100)))
            
            ;; Increment nonce
            (var-set subscription-nonce (+ subscription-id u1))
            
            (ok subscription-id)
        )
    )
)

;; Execute payment (can be called by subscriber or authorized puller)
(define-public (execute-payment (subscriber principal) (subscription-id uint))
    (let (
        (subscription-data (unwrap! 
            (map-get? subscriptions {subscriber: subscriber, subscription-id: subscription-id})
            err-subscription-not-found
        ))
        (current-block stacks-block-height)
    )
        (begin
            ;; Check authorization
            (asserts! 
                (or 
                    (is-eq tx-sender subscriber)
                    (is-authorized-puller tx-sender)
                )
                err-not-authorized
            )
            
            ;; Check if subscription is active
            (asserts! (get active subscription-data) err-subscription-inactive)
            
            ;; Check if payment is due
            (asserts! (<= (get next-payment-block subscription-data) current-block) err-payment-not-due)
            
            ;; Check max payments limit
            (match (get max-payments subscription-data)
                max-limit 
                    (asserts! (< (get total-payments-made subscription-data) max-limit) err-subscription-inactive)
                true
            )
            
            ;; Execute payment transfer
            (try! (stx-transfer? 
                (get amount subscription-data)
                subscriber
                (get recipient subscription-data)
            ))
            
            ;; Update subscription data
            (let (
                (new-payments-count (+ (get total-payments-made subscription-data) u1))
                (new-next-payment (calculate-next-payment current-block (get interval-blocks subscription-data)))
                (should-deactivate 
                    (match (get max-payments subscription-data)
                        max-limit (>= new-payments-count max-limit)
                        false
                    )
                )
            )
                (map-set subscriptions 
                    {subscriber: subscriber, subscription-id: subscription-id}
                    (merge subscription-data {
                        last-payment-block: current-block,
                        next-payment-block: new-next-payment,
                        total-payments-made: new-payments-count,
                        active: (and (get auto-renew subscription-data) (not should-deactivate))
                    })
                )
            )
            
            (ok true)
        )
    )
)

;; Cancel subscription
(define-public (cancel-subscription (subscription-id uint))
    (let (
        (subscription-data (unwrap! 
            (map-get? subscriptions {subscriber: tx-sender, subscription-id: subscription-id})
            err-subscription-not-found
        ))
    )
        (begin
            (asserts! (get active subscription-data) err-subscription-inactive)
            
            (ok (map-set subscriptions 
                {subscriber: tx-sender, subscription-id: subscription-id}
                (merge subscription-data {active: false})
            ))
        )
    )
)

;; Reactivate subscription
(define-public (reactivate-subscription (subscription-id uint))
    (let (
        (subscription-data (unwrap! 
            (map-get? subscriptions {subscriber: tx-sender, subscription-id: subscription-id})
            err-subscription-not-found
        ))
        (current-block stacks-block-height)
    )
        (begin
            (asserts! (not (get active subscription-data)) err-subscription-exists)
            
            ;; Reset next payment block to future
            (let (
                (new-next-payment (calculate-next-payment current-block (get interval-blocks subscription-data)))
            )
                (ok (map-set subscriptions 
                    {subscriber: tx-sender, subscription-id: subscription-id}
                    (merge subscription-data {
                        active: true,
                        next-payment-block: new-next-payment,
                        last-payment-block: current-block
                    })
                ))
            )
        )
    )
)

;; Update subscription amount
(define-public (update-subscription-amount (subscription-id uint) (new-amount uint))
    (let (
        (subscription-data (unwrap! 
            (map-get? subscriptions {subscriber: tx-sender, subscription-id: subscription-id})
            err-subscription-not-found
        ))
    )
        (begin
            (asserts! (> new-amount u0) err-invalid-amount)
            
            (ok (map-set subscriptions 
                {subscriber: tx-sender, subscription-id: subscription-id}
                (merge subscription-data {amount: new-amount})
            ))
        )
    )
)

;; Toggle auto-renew
(define-public (toggle-auto-renew (subscription-id uint))
    (let (
        (subscription-data (unwrap! 
            (map-get? subscriptions {subscriber: tx-sender, subscription-id: subscription-id})
            err-subscription-not-found
        ))
    )
        (ok (map-set subscriptions 
            {subscriber: tx-sender, subscription-id: subscription-id}
            (merge subscription-data {auto-renew: (not (get auto-renew subscription-data))})
        ))
    )
)

;; Authorize payment puller (automated service)
(define-public (authorize-puller (puller principal))
    (begin
        (asserts! (is-eq tx-sender contract-owner) err-owner-only)
        (ok (map-set authorized-pullers puller true))
    )
)

;; Revoke payment puller
(define-public (revoke-puller (puller principal))
    (begin
        (asserts! (is-eq tx-sender contract-owner) err-owner-only)
        (ok (map-delete authorized-pullers puller))
    )
)

;; Batch execute multiple payments (for automated pullers)
(define-public (batch-execute-payments (payments (list 50 {subscriber: principal, subscription-id: uint})))
    (begin
        (asserts! (is-authorized-puller tx-sender) err-not-authorized)
        (ok (map execute-payment-wrapper payments))
    )
)

;; Helper for batch execution
(define-private (execute-payment-wrapper (payment {subscriber: principal, subscription-id: uint}))
    (match (execute-payment (get subscriber payment) (get subscription-id payment))
        success true
        error false
    )
)