import React, { useState } from 'react';
import { X, CreditCard, Banknote, ShieldAlert, CheckCircle2, ArrowRight } from 'lucide-react';
import type { Payment } from '../types';
import { paymentApi } from '../api/client';

const isValidCardNumber = (number: string) => {
  const digits = number.replace(/\D/g, '');
  if (digits.length < 12 || digits.length > 19) return false;

  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let digit = Number(digits[index]);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
};

const isValidExpiry = (expiry: string) => {
  const match = /^(0[1-9]|1[0-2])\/(\d{2})$/.exec(expiry);
  if (!match) return false;
  const year = 2000 + Number(match[2]);
  const month = Number(match[1]);
  const now = new Date();
  return year > now.getFullYear() || (year === now.getFullYear() && month >= now.getMonth() + 1);
};

const formatExpiry = (value: string) => {
  const digits = value.replace(/\D/g, '').slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits;
};

interface PaymentModalProps {
  payment: Payment | null;
  onClose: () => void;
  onSuccess: () => void;
}

export const PaymentModal: React.FC<PaymentModalProps> = ({ payment, onClose, onSuccess }) => {
  const [method, setMethod] = useState<'CARD' | 'CASH'>('CARD');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [cardholder, setCardholder] = useState('');
  const [cardNumber, setCardNumber] = useState('');
  const [expiry, setExpiry] = useState('');
  const [cvc, setCvc] = useState('');

  const clearCardDetails = () => {
    setCardholder('');
    setCardNumber('');
    setExpiry('');
    setCvc('');
  };
  const handleClose = () => {
    clearCardDetails();
    onClose();
  };

  if (!payment) return null;

  const handlePay = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);

    if (method === 'CARD') {
      if (!cardholder.trim()) {
        setError('Enter the cardholder name.');
        return;
      }
      if (!isValidCardNumber(cardNumber)) {
        setError('Enter a valid card number.');
        return;
      }
      if (!isValidExpiry(expiry)) {
        setError('Enter a valid, unexpired expiry date in MM/YY format.');
        return;
      }
      if (!/^\d{3,4}$/.test(cvc)) {
        setError('Enter a valid 3- or 4-digit CVC.');
        return;
      }

      // Card values are only checked in the browser; never send them to the API.
      clearCardDetails();
    }

    setSubmitting(true);
    try {
      if (method === 'CARD') {
        await paymentApi.processDemoCardPayment(payment.id);
      } else {
        await paymentApi.processCashPayment(payment.id);
      }

      setSuccess(true);
      setTimeout(() => {
        onSuccess();
      }, 1200);
    } catch (err: any) {
      setError(err.message || 'Payment processing failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs">
      <div className="bg-white max-w-md w-full border border-slate-400 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-300 bg-slate-100 font-mono">
          <div>
            <h3 className="text-sm font-bold uppercase tracking-wider text-slate-950">Process Payment</h3>
            <p className="text-xs text-slate-600">Booking #{payment.bookingId} • {payment.customerEmail}</p>
          </div>
          <button
            onClick={handleClose}
            className="p-1 text-slate-500 hover:text-slate-950 hover:bg-slate-200 border border-transparent hover:border-slate-300 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {success ? (
          <div className="p-8 text-center space-y-3 font-mono">
            <div className="w-12 h-12 bg-emerald-100 border border-emerald-300 text-emerald-800 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <h4 className="text-sm font-bold uppercase text-slate-950">Payment Complete</h4>
            <p className="text-xs text-slate-600">
              {method === 'CARD' ? 'Test payment recorded. No charge was made.' : 'Cash payment recorded. Booking confirmation will follow.'}
            </p>
          </div>
        ) : (
          <form onSubmit={handlePay} className="p-6 space-y-4">
            {/* Amount Summary */}
            <div className="p-4 bg-slate-950 text-white border border-slate-800 flex items-center justify-between font-mono">
              <div>
                <span className="text-[10px] uppercase font-bold text-slate-400 block">Total Due</span>
                <span className="text-xs text-slate-300">Incl. ${payment.deposit.toFixed(2)} deposit</span>
              </div>
              <div className="text-xl font-bold font-mono">${payment.amount.toFixed(2)}</div>
            </div>

            {error && (
              <div className="p-3 bg-rose-50 border border-rose-300 flex items-start gap-2.5 text-xs text-rose-900 font-mono">
                <ShieldAlert className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {/* Payment Method Switcher */}
            <div>
              <label className="block text-xs font-mono font-bold uppercase text-slate-700 mb-1.5">Payment Method</label>
              <div className="grid grid-cols-2 gap-2 font-mono">
                <button
                  type="button"
                  onClick={() => setMethod('CARD')}
                  className={`py-2 px-3 text-xs font-bold uppercase border flex items-center justify-center gap-2 cursor-pointer transition-all ${
                    method === 'CARD'
                      ? 'bg-slate-950 text-white border-slate-950'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                  }`}
                >
                  <CreditCard className="w-4 h-4" /> Credit Card
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearCardDetails();
                    setMethod('CASH');
                  }}
                  className={`py-2 px-3 text-xs font-bold uppercase border flex items-center justify-center gap-2 cursor-pointer transition-all ${
                    method === 'CASH'
                      ? 'bg-slate-950 text-white border-slate-950'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                  }`}
                >
                  <Banknote className="w-4 h-4" /> Cash Desk
                </button>
              </div>
            </div>

            {method === 'CARD' ? (
              <div className="space-y-3">
                <label className="block text-xs font-mono font-bold uppercase text-slate-700">
                  Cardholder name
                  <input
                    autoComplete="off"
                    className="mt-1 w-full border border-slate-300 px-3 py-2 font-normal normal-case"
                    value={cardholder}
                    onChange={(event) => setCardholder(event.target.value)}
                    required
                  />
                </label>
                <label className="block text-xs font-mono font-bold uppercase text-slate-700">
                  Card number
                  <input
                    autoComplete="off"
                    inputMode="numeric"
                    maxLength={23}
                    className="mt-1 w-full border border-slate-300 px-3 py-2 font-normal normal-case"
                    value={cardNumber}
                    onChange={(event) => setCardNumber(event.target.value.replace(/[^\d ]/g, '').slice(0, 23))}
                    required
                  />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs font-mono font-bold uppercase text-slate-700">
                    Expiry (MM/YY)
                    <input
                      autoComplete="off"
                      inputMode="numeric"
                      maxLength={5}
                      placeholder="MM/YY"
                      className="mt-1 w-full border border-slate-300 px-3 py-2 font-normal normal-case"
                      value={expiry}
                      onChange={(event) => setExpiry(formatExpiry(event.target.value))}
                      required
                    />
                  </label>
                  <label className="block text-xs font-mono font-bold uppercase text-slate-700">
                    CVC
                    <input
                      autoComplete="off"
                      inputMode="numeric"
                      maxLength={4}
                      className="mt-1 w-full border border-slate-300 px-3 py-2 font-normal normal-case"
                      value={cvc}
                      onChange={(event) => setCvc(event.target.value.replace(/\D/g, '').slice(0, 4))}
                      required
                    />
                  </label>
                </div>
              </div>
            ) : (
              <div className="p-4 bg-slate-50 border border-slate-300 text-xs text-slate-700 font-mono">
                Counter staff will record <strong className="text-slate-950">${payment.amount.toFixed(2)}</strong> cash collection at vehicle handover.
              </div>
            )}

            {/* Actions */}
            <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
              <button
                type="button"
                onClick={handleClose}
                className="px-4 py-2 text-xs font-bold uppercase font-mono text-slate-700 hover:text-slate-950 border border-slate-300 hover:bg-slate-100 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              {method === 'CARD' && (
                <span className="mr-auto text-[10px] text-slate-500 font-mono">
                  Test transaction only — no real charge.
                </span>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="px-5 py-2 text-xs font-bold uppercase font-mono tracking-wider text-white bg-slate-950 border border-slate-950 hover:bg-slate-800 disabled:opacity-50 transition-colors flex items-center gap-2 cursor-pointer"
              >
                {submitting ? 'Processing...' : method === 'CARD' ? `Pay $${payment.amount.toFixed(2)}` : `Record $${payment.amount.toFixed(2)} Cash`}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
