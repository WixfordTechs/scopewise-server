declare module "shurjopay" {
    interface ShurjoPayInstance {
        config(
            rootUrl: string,
            merchantUsername: string,
            merchantPassword: string,
            merchantKeyPrefix: string,
            returnUrl: string,
        ): void;
        makePayment(
            params: Record<string, unknown>,
            onSuccess: (data: unknown) => void,
            onError: (error: unknown) => void,
        ): void;
        verifyPayment(
            orderId: string,
            onSuccess: (data: unknown) => void,
            onError: (error: unknown) => void,
        ): void;
        paymentStatus(
            orderId: string,
            onSuccess: (data: unknown) => void,
            onError: (error: unknown) => void,
        ): void;
    }

    const factory: () => ShurjoPayInstance;
    export default factory;
}
