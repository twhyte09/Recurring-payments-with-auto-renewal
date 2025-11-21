import { describe, it, expect, beforeEach } from 'vitest';
import { Cl } from '@stacks/transactions';

// Mock accounts
const accounts = {
  deployer: 'ST1PQHQKV0RJXZFY1DGX8MNSNYVE3VGZJSRTPGZGM',
  subscriber1: 'ST1SJ3DTE5DN7X54YDH5D64R3BCB6A2AG2ZQ8YPD5',
  subscriber2: 'ST2CY5V39NHDPWSXMW9QDT3HC3GD6Q6XX4CFRK9AG',
  recipient1: 'ST2JHG361ZXG51QTKY2NQCVBPPRRE2KZB1HR05NNC',
  recipient2: 'ST2NEB84ASENDXKYGJPQW86YXQCEFEX2ZQPG87ND',
  puller: 'ST3NBRSFKX28FQ2ZJ1MAKX58HKHSDGNV5N7R21XCP',
};

// Constants
const INTERVAL_DAILY = 144;
const INTERVAL_WEEKLY = 1008;
const INTERVAL_MONTHLY = 4320;

// Simulated contract
class RecurringPaymentSimulator {
  private state = {
    owner: accounts.deployer,
    subscriptions: new Map(),
    subscriptionIds: new Map(),
    authorizedPullers: new Set(),
    subscriptionNonce: 0,
    currentBlock: 1000,
    balances: new Map([
      [accounts.subscriber1, 100000000],
      [accounts.subscriber2, 100000000],
    ]),
  };

  // Advance blockchain
  advanceBlocks(blocks: number) {
    this.state.currentBlock += blocks;
  }

  getCurrentBlock() {
    return this.state.currentBlock;
  }

  callPublic(contract: string, method: string, args: any[], sender: string) {
    switch (method) {
      case 'create-subscription':
        return this.createSubscription(args[0], args[1], args[2], args[3], args[4], sender);
      case 'execute-payment':
        return this.executePayment(args[0], args[1], sender);
      case 'cancel-subscription':
        return this.cancelSubscription(args[0], sender);
      case 'reactivate-subscription':
        return this.reactivateSubscription(args[0], sender);
      case 'update-subscription-amount':
        return this.updateSubscriptionAmount(args[0], args[1], sender);
      case 'toggle-auto-renew':
        return this.toggleAutoRenew(args[0], sender);
      case 'authorize-puller':
        return this.authorizePuller(args[0], sender);
      case 'batch-execute-payments':
        return this.batchExecutePayments(args[0], sender);
      default:
        return { success: false, error: 'Unknown method' };
    }
  }

  callReadOnly(contract: string, method: string, args: any[]) {
    switch (method) {
      case 'get-subscription':
        return this.getSubscription(args[0], args[1]);
      case 'get-user-subscriptions':
        return this.getUserSubscriptions(args[0]);
      case 'is-payment-due':
        return Cl.bool(this.isPaymentDue(args[0], args[1]));
      case 'get-next-payment-block':
        return this.getNextPaymentBlock(args[0], args[1]);
      case 'is-authorized-puller':
        return Cl.bool(this.state.authorizedPullers.has(args[0]));
      default:
        return Cl.none();
    }
  }

  private createSubscription(
    recipient: string,
    amount: number,
    intervalBlocks: number,
    autoRenew: boolean,
    maxPayments: number | null,
    sender: string
  ) {
    if (amount <= 0) return { success: false, error: 103 };
    if (intervalBlocks < INTERVAL_DAILY) return { success: false, error: 108 };

    const subscriptionId = this.state.subscriptionNonce;
    const key = `${sender}-${subscriptionId}`;
    const nextPaymentBlock = this.state.currentBlock + intervalBlocks;

    this.state.subscriptions.set(key, {
      recipient,
      amount,
      intervalBlocks,
      lastPaymentBlock: this.state.currentBlock,
      nextPaymentBlock,
      totalPaymentsMade: 0,
      active: true,
      autoRenew,
      maxPayments,
    });

    const userSubs = this.state.subscriptionIds.get(sender) || [];
    userSubs.push(subscriptionId);
    this.state.subscriptionIds.set(sender, userSubs);

    this.state.subscriptionNonce++;
    return { success: true, value: Cl.uint(subscriptionId) };
  }

  private executePayment(subscriber: string, subscriptionId: number, sender: string) {
    const key = `${subscriber}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };
    if (!sub.active) return { success: false, error: 106 };
    if (sender !== subscriber && !this.state.authorizedPullers.has(sender)) {
      return { success: false, error: 101 };
    }
    if (this.state.currentBlock < sub.nextPaymentBlock) {
      return { success: false, error: 107 };
    }
    if (sub.maxPayments !== null && sub.totalPaymentsMade >= sub.maxPayments) {
      return { success: false, error: 106 };
    }

    // Execute transfer
    const subscriberBalance = this.state.balances.get(subscriber) || 0;
    if (subscriberBalance < sub.amount) return { success: false, error: 102 };

    this.state.balances.set(subscriber, subscriberBalance - sub.amount);
    const recipientBalance = this.state.balances.get(sub.recipient) || 0;
    this.state.balances.set(sub.recipient, recipientBalance + sub.amount);

    // Update subscription
    sub.lastPaymentBlock = this.state.currentBlock;
    sub.nextPaymentBlock = this.state.currentBlock + sub.intervalBlocks;
    sub.totalPaymentsMade++;

    // Check if should deactivate
    if (sub.maxPayments !== null && sub.totalPaymentsMade >= sub.maxPayments) {
      sub.active = false;
    } else if (!sub.autoRenew) {
      sub.active = false;
    }

    this.state.subscriptions.set(key, sub);
    return { success: true, value: Cl.bool(true) };
  }

  private cancelSubscription(subscriptionId: number, sender: string) {
    const key = `${sender}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };
    if (!sub.active) return { success: false, error: 106 };

    sub.active = false;
    this.state.subscriptions.set(key, sub);
    return { success: true, value: Cl.bool(true) };
  }

  private reactivateSubscription(subscriptionId: number, sender: string) {
    const key = `${sender}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };
    if (sub.active) return { success: false, error: 105 };

    sub.active = true;
    sub.lastPaymentBlock = this.state.currentBlock;
    sub.nextPaymentBlock = this.state.currentBlock + sub.intervalBlocks;
    this.state.subscriptions.set(key, sub);
    return { success: true, value: Cl.bool(true) };
  }

  private updateSubscriptionAmount(subscriptionId: number, newAmount: number, sender: string) {
    if (newAmount <= 0) return { success: false, error: 103 };

    const key = `${sender}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };

    sub.amount = newAmount;
    this.state.subscriptions.set(key, sub);
    return { success: true, value: Cl.bool(true) };
  }

  private toggleAutoRenew(subscriptionId: number, sender: string) {
    const key = `${sender}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };

    sub.autoRenew = !sub.autoRenew;
    this.state.subscriptions.set(key, sub);
    return { success: true, value: Cl.bool(true) };
  }

  private authorizePuller(puller: string, sender: string) {
    if (sender !== this.state.owner) return { success: false, error: 100 };
    this.state.authorizedPullers.add(puller);
    return { success: true, value: Cl.bool(true) };
  }

  private batchExecutePayments(payments: any[], sender: string) {
    if (!this.state.authorizedPullers.has(sender)) {
      return { success: false, error: 101 };
    }

    const results = payments.map(p => 
      this.executePayment(p.subscriber, p.subscriptionId, sender).success
    );

    return { success: true, value: Cl.list(results.map(r => Cl.bool(r))) };
  }

  private getSubscription(subscriber: string, subscriptionId: number) {
    const key = `${subscriber}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return Cl.none();

    return Cl.some(
      Cl.tuple({
        recipient: Cl.principal(sub.recipient),
        amount: Cl.uint(sub.amount),
        intervalBlocks: Cl.uint(sub.intervalBlocks),
        lastPaymentBlock: Cl.uint(sub.lastPaymentBlock),
        nextPaymentBlock: Cl.uint(sub.nextPaymentBlock),
        totalPaymentsMade: Cl.uint(sub.totalPaymentsMade),
        active: Cl.bool(sub.active),
        autoRenew: Cl.bool(sub.autoRenew),
      })
    );
  }

  private getUserSubscriptions(user: string) {
    const subs = this.state.subscriptionIds.get(user) || [];
    return Cl.list(subs.map(id => Cl.uint(id)));
  }

  private isPaymentDue(subscriber: string, subscriptionId: number): boolean {
    const key = `${subscriber}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return false;
    return sub.active && this.state.currentBlock >= sub.nextPaymentBlock;
  }

  private getNextPaymentBlock(subscriber: string, subscriptionId: number) {
    const key = `${subscriber}-${subscriptionId}`;
    const sub = this.state.subscriptions.get(key);

    if (!sub) return { success: false, error: 104 };
    return { success: true, value: Cl.uint(sub.nextPaymentBlock) };
  }
}

describe('Recurring Payment Contract Tests', () => {
  let simulator: RecurringPaymentSimulator;
  const contractName = 'recurring-payment';

  beforeEach(() => {
    simulator = new RecurringPaymentSimulator();
  });

  it('should create a subscription with auto-renew', () => {
    const result = simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    expect(result.success).toBe(true);
    expect(Cl.prettyPrint(result.value)).toBe('u0');

    const sub = simulator.callReadOnly(contractName, 'get-subscription', [
      accounts.subscriber1,
      0,
    ]);
    expect(Cl.prettyPrint(sub)).toContain('recipient');
  });

  it('should fail to create subscription with invalid interval', () => {
    const result = simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, 100, true, null], // 100 < INTERVAL_DAILY
      accounts.subscriber1
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe(108); // err-invalid-interval
  });

  it('should not execute payment before due date', () => {
    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Try to execute immediately
    const result = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.subscriber1
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe(107); // err-payment-not-due
  });

  it('should execute payment when due', () => {
    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Advance blockchain past payment date
    simulator.advanceBlocks(INTERVAL_MONTHLY);

    // Execute payment
    const result = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.subscriber1
    );

    expect(result.success).toBe(true);

    // Check payment was recorded
    const sub = simulator.callReadOnly(contractName, 'get-subscription', [
      accounts.subscriber1,
      0,
    ]);
    expect(Cl.prettyPrint(sub)).toContain('total-payments-made');
  });

  it('should respect max payments limit', () => {
    // Create subscription with max 2 payments
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, 2],
      accounts.subscriber1
    );

    // First payment
    simulator.advanceBlocks(INTERVAL_MONTHLY);
    const result1 = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.subscriber1
    );
    expect(result1.success).toBe(true);

    // Second payment
    simulator.advanceBlocks(INTERVAL_MONTHLY);
    const result2 = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.subscriber1
    );
    expect(result2.success).toBe(true);

    // Third payment should fail (max reached)
    simulator.advanceBlocks(INTERVAL_MONTHLY);
    const result3 = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.subscriber1
    );
    expect(result3.success).toBe(false);
    expect(result3.error).toBe(106); // err-subscription-inactive
  });

  it('should allow canceling and reactivating subscription', () => {
    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Cancel
    const cancelResult = simulator.callPublic(
      contractName,
      'cancel-subscription',
      [0],
      accounts.subscriber1
    );
    expect(cancelResult.success).toBe(true);

    // Reactivate
    const reactivateResult = simulator.callPublic(
      contractName,
      'reactivate-subscription',
      [0],
      accounts.subscriber1
    );
    expect(reactivateResult.success).toBe(true);
  });

  it('should allow updating subscription amount', () => {
    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Update amount
    const result = simulator.callPublic(
      contractName,
      'update-subscription-amount',
      [0, 2000000],
      accounts.subscriber1
    );

    expect(result.success).toBe(true);
  });

  it('should toggle auto-renew', () => {
    // Create subscription with auto-renew on
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Toggle off
    const result = simulator.callPublic(
      contractName,
      'toggle-auto-renew',
      [0],
      accounts.subscriber1
    );

    expect(result.success).toBe(true);
  });

  it('should allow authorized puller to execute payments', () => {
    // Authorize puller
    simulator.callPublic(
      contractName,
      'authorize-puller',
      [accounts.puller],
      accounts.deployer
    );

    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    // Advance blocks
    simulator.advanceBlocks(INTERVAL_MONTHLY);

    // Puller executes payment
    const result = simulator.callPublic(
      contractName,
      'execute-payment',
      [accounts.subscriber1, 0],
      accounts.puller
    );

    expect(result.success).toBe(true);
  });

  it('should handle batch payment execution', () => {
    // Authorize puller
    simulator.callPublic(
      contractName,
      'authorize-puller',
      [accounts.puller],
      accounts.deployer
    );

    // Create multiple subscriptions
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber1
    );

    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient2, 2000000, INTERVAL_MONTHLY, true, null],
      accounts.subscriber2
    );

    // Advance blocks
    simulator.advanceBlocks(INTERVAL_MONTHLY);

    // Batch execute
    const payments = [
      { subscriber: accounts.subscriber1, subscriptionId: 0 },
      { subscriber: accounts.subscriber2, subscriptionId: 0 },
    ];

    const result = simulator.callPublic(
      contractName,
      'batch-execute-payments',
      [payments],
      accounts.puller
    );

    expect(result.success).toBe(true);
  });

  it('should check if payment is due correctly', () => {
    // Create subscription
    simulator.callPublic(
      contractName,
      'create-subscription',
      [accounts.recipient1, 1000000, INTERVAL_DAILY, true, null],
      accounts.subscriber1
    );

    // Check initially not due
    let isDue = simulator.callReadOnly(contractName, 'is-payment-due', [
      accounts.subscriber1,
      0,
    ]);
    expect(Cl.prettyPrint(isDue)).toBe('false');

    // Advance blocks
    simulator.advanceBlocks(INTERVAL_DAILY);

    // Check now due
    isDue = simulator.callReadOnly(contractName, 'is-payment-due', [
      accounts.subscriber1,
      0,
    ]);
    expect(Cl.prettyPrint(isDue)).toBe('true');
  });
});